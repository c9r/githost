// The record aspect's actor message (queue.ts's conventions): record/compute, one record pass.
// Armed by a branch update (RecordOps.refsMoved) through the aspect's mark, so a burst of pushes is
// one pass, and by a pass that leaves work (a rebuild's next page, the first build's catch-up diff,
// refs that moved meanwhile).
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as RecordOps from "./record-ops.ts";

interface RecordComputeMessage {
  readonly type: "record/compute";
}

type RecordMessage = RecordComputeMessage;

function receiveRecordMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  _message: RecordMessage,
): Promise<void> {
  return RecordOps.compute(
    { context: receive.context, claims: undefined, iss: undefined },
    Date.now(),
  );
}

const recordPolicies: Queue.Policies<RecordMessage> = {
  "record/compute": {
    kind: "may-be-dropped",
    why: "A derived index, rebuilt from git: a lost pass leaves the record at its last tip until the next branch update arms another (a mark older than a minute is taken as lost and replaced). The engine's record pass 1; a directory batch for the logins authors and @names name 1, and for the owner's agents of bare @names 1.",
    cost: 3,
  },
};

export type { RecordMessage as Message };
export { receiveRecordMessage as receive, recordPolicies as policies };
