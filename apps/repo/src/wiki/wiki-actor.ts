// The wiki aspect's queued work: `wiki/sync`, a parent's changed row told to its wiki (wiki-ops.ts),
// and `wiki/index`, a step of a wiki's index (wiki-index-ops.ts).
import * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import type { IndexMessage } from "./wiki-index-note.ts";
import * as WikiIndexOps from "./wiki-index-ops.ts";
import * as WikiOps from "./wiki-ops.ts";

type WikiMessage = WikiOps.SyncMessage | IndexMessage;

async function receiveWikiMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: WikiMessage,
): Promise<void> {
  switch (message.type) {
    case "wiki/sync":
      return WikiOps.syncStep(access.context);
    case "wiki/index":
      return WikiIndexOps.receive(access.context);
    default:
      return Queue.unknownMessage(message);
  }
}

const wikiPolicies: Queue.Policies<WikiMessage> = {
  "wiki/sync": {
    kind: "may-be-dropped",
    why: "A wiki asks its repository what it is before it answers anything (wiki-ops.ts follow), so one that missed this is right again at its next request. It's told so that one nobody asks does its own queued work for the payer it has now. Queued because it follows a commit, and a failed call is tried again. One call to the wiki, with the row as it is when it runs, so a later change's carries every earlier one.",
    cost: 1,
  },
  "wiki/index": {
    kind: "may-be-dropped",
    why: "A step of the index of a wiki's pages, after a change to its branch or while pages are left to read. The work is the difference between the branch's files and the index's rows, so one that's lost leaves it whole for the next change, or the next search, which takes a step itself. Two engine calls: the files, and at most 100 pages. A failure is logged, never thrown. Rows: one a page of the wiki read (at most MAX_WIKI_FILES), and about 3 written for each page that changed, at most 100 a step (400 pages, two changed: 417 read, 11 written); declared for a change of a few pages of a small wiki, as the rows suite's is.",
    cost: 2,
    rows: { read: 20, written: 10 },
  },
};

export type { WikiMessage as Message };
export { receiveWikiMessage as receive, wikiPolicies as policies };
