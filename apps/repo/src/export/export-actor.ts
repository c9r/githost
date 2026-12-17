// The export aspect's actor messages: export/expire, scheduled at a start for HOLD_MS on, drops a
// snapshot its client hasn't read for that long, with its triggers, saved rows and pins (and looks
// again when a read held it longer); export/restore-expire, scheduled for KEEP_MS on, a restore's
// staging, and its uploads still open.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ExportOps from "./export-ops.ts";
import * as RestoreOps from "./restore-ops.ts";

interface ExportExpireMessage {
  readonly type: "export/expire";
  readonly id: string;
}

/** A restore's staging, scheduled at its start for KEEP_MS on. */
interface RestoreExpireMessage {
  readonly type: "export/restore-expire";
  readonly id: string;
}

type ExportMessage = ExportExpireMessage | RestoreExpireMessage;

function receiveExportMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ExportMessage,
): Promise<void> {
  if (message.type === "export/restore-expire")
    return RestoreOps.expire(access.context, message.id);
  ExportOps.expire(access.context, message.id);
  return Promise.resolve();
}

const exportPolicies: Queue.Policies<ExportMessage> = {
  "export/expire": {
    kind: "must-not-be-lost",
    why: "Scheduled: a snapshot left open keeps its triggers on every exported table and its packs from collection, and only this drops one nobody ended. Its receiver is one SQL transaction and never throws.",
    cost: 0,
  },
  "export/restore-expire": {
    kind: "must-not-be-lost",
    why: "Scheduled: a restore left open keeps its staged rows and its multipart uploads open, and only this drops one nobody committed or ended and aborts its uploads. Its receiver is one SQL transaction and an abort per open upload, and never throws.",
    cost: RestoreOps.MAX_OPEN_UPLOADS,
  },
};

export type { ExportMessage as Message };
export { receiveExportMessage as receive, exportPolicies as policies };
