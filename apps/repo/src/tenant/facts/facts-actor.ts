// The facts aspect's queued work: writing the Tenant's search facts to its fact store
// (facts-ops.ts), a page a message, queued by ingest's marks and by the backfill.
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as FactsOps from "./facts-ops.ts";

interface FactsWriteMessage {
  readonly type: "facts/write";
}

type FactsMessage = FactsWriteMessage;

const factsPolicies: Queue.Policies<FactsMessage> = {
  "facts/write": {
    kind: "must-not-be-lost",
    why: "The only way a repository's search facts reach its fact store: a lost one leaves the marks waiting for the next change. A failed write throws, and the drain tries it again; the marks stay until a write clears them.",
    cost: 2,
    rows: { read: 40, written: 6 },
  },
};

async function receiveFactsMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: FactsMessage,
): Promise<void> {
  // Its one message, facts/write, carries nothing: the marks are the work.
  await FactsOps.write(access.context);
}

export type { FactsMessage as Message };
export { factsPolicies as policies, receiveFactsMessage as receive };
