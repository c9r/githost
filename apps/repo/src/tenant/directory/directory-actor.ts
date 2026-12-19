// The directory aspect's queued work: the archived backfill (directory-archived-ops.ts), a page of
// repositories a message.
import type * as Queue from "@githost/lib/queue";
import type * as Tenant from "../tenant.ts";
import * as DirectoryArchivedOps from "./directory-archived-ops.ts";

interface DirectoryArchivedMessage {
  readonly type: "directory/archived";
}

type DirectoryMessage = DirectoryArchivedMessage;

const directoryPolicies: Queue.Policies<DirectoryMessage> = {
  "directory/archived": {
    kind: "must-not-be-lost",
    why: "The backfill's next page: a lost one leaves repositories archived before repo/facts carried it on the review lists until the next wake queues it again. A failed call throws, and the drain tries the page again.",
    cost: DirectoryArchivedOps.ASKED_AT_ONCE,
  },
};

async function receiveDirectoryMessage(
  access: Queue.ReceiveAccess<Tenant.Context>,
  _message: DirectoryMessage,
): Promise<void> {
  await DirectoryArchivedOps.step(access.context);
}

export type { DirectoryMessage as Message };
export { directoryPolicies as policies, receiveDirectoryMessage as receive };
