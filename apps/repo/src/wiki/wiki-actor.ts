// The wiki aspect's queued work (wiki-ops.ts): `wiki/sync`, a parent's changed row told to its wiki.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as WikiOps from "./wiki-ops.ts";

type WikiMessage = WikiOps.SyncMessage;

// One message type: `wiki/sync`, the row as it is when it runs.
async function receiveWikiMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  _message: WikiMessage,
): Promise<void> {
  await WikiOps.syncStep(access.context);
}

const wikiPolicies: Queue.Policies<WikiMessage> = {
  "wiki/sync": {
    kind: "must-not-be-lost",
    why: "A wiki reads and writes as its parent does, from the parent's name, owner, payer, visibility and state as it last heard them: lost, a parent made private leaves its wiki readable as public, and a transferred one leaves it asking the old payer. One call to the wiki, with the row as it is when it runs, so a later change's sync carries every earlier one.",
    cost: 1,
  },
};

export type { WikiMessage as Message };
export { receiveWikiMessage as receive, wikiPolicies as policies };
