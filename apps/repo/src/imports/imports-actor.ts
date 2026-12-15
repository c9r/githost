// The imports aspect's actor message: imports/expire, scheduled at an import's start for its
// expiry (IMPORT_UPLOAD_MS). An upload still open then is aborted; one completed has no row left.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as ImportsOps from "./imports-ops.ts";

interface ImportsExpireMessage {
  readonly type: "imports/expire";
  readonly id: string;
}

type ImportsMessage = ImportsExpireMessage;

async function receiveImportsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: ImportsMessage,
): Promise<void> {
  await ImportsOps.expire(access.context, message.id);
}

const importsPolicies: Queue.Policies<ImportsMessage> = {
  "imports/expire": {
    kind: "may-be-dropped",
    why: "An upload left open is aborted by R2's lifecycle rule for unfinished uploads too, and its row only names it: a lost expiry leaves a row nobody reads and an upload R2 removes.",
    cost: 1,
  },
};

export type { ImportsMessage as Message };
export { receiveImportsMessage as receive, importsPolicies as policies };
