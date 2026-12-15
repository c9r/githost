// The export aspect's actor message: export/expire, scheduled at a snapshot's start for KEEP_MS on.
// A snapshot still open then is dropped, with its triggers, saved rows and pins.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ExportOps from "./export-ops.ts";

interface ExportExpireMessage {
  readonly type: "export/expire";
  readonly id: string;
}

type ExportMessage = ExportExpireMessage;

function receiveExportMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ExportMessage,
): Promise<void> {
  ExportOps.expire(access.context, message.id);
  return Promise.resolve();
}

const exportPolicies: Queue.Policies<ExportMessage> = {
  "export/expire": {
    kind: "must-not-be-lost",
    why: "Scheduled: a snapshot left open keeps its triggers on every exported table and its packs from collection, and only this drops one nobody ended. Its receiver is one SQL transaction and never throws.",
    cost: 0,
  },
};

export type { ExportMessage as Message };
export { receiveExportMessage as receive, exportPolicies as policies };
