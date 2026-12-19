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
    kind: "may-be-dropped",
    why: "A wiki asks its repository what it is before it answers anything (wiki-ops.ts follow), so one that missed this is right again at its next request. It's told so that one nobody asks does its own queued work for the payer it has now. Queued because it follows a commit, and a failed call is tried again. One call to the wiki, with the row as it is when it runs, so a later change's carries every earlier one.",
    cost: 1,
  },
};

export type { WikiMessage as Message };
export { receiveWikiMessage as receive, wikiPolicies as policies };
