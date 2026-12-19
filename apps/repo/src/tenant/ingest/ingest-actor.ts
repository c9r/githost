// The ingest aspect's queued work: replaying kept events once the code has changed
// (refused-replay-ops.ts).
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as ReplayOps from "./refused-replay-ops.ts";

type IngestMessage = ReplayOps.ReplayMessage;

const ingestPolicies: Queue.Policies<IngestMessage> = {
  "ingest/replay": {
    kind: "may-be-dropped",
    why: "Takes kept refused events again after a deploy. Dropped, they stay kept, and the next change of code replays them; an administrator can replay one by hand meanwhile. Rows only, no calls.",
    cost: 0,
    // A step applies at most STEP (20) events, fewer than a delivery's batch of 100, whose ceiling
    // this is, with the marker's row and its cursor.
    rows: { read: 42, written: 33 },
  },
};

function receiveIngestMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: IngestMessage,
): void {
  ReplayOps.step(access.context, Date.now());
}

export type { IngestMessage as Message };
export { ingestPolicies as policies, receiveIngestMessage as receive };
