// The record aspect's actor messages (queue.ts's conventions): record/compute, one record pass, and
// record/feed, one step of the decision feed (record-feed.ts).
// Armed by a branch update (RecordOps.refsMoved) through the aspect's mark, so a burst of pushes is
// one pass, and by a pass that leaves work (a rebuild's next page, the first build's catch-up diff,
// refs that moved meanwhile).
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as RecordFeed from "./record-feed.ts";
import * as RecordOps from "./record-ops.ts";

interface RecordComputeMessage {
  readonly type: "record/compute";
}

interface RecordFeedMessage {
  readonly type: "record/feed";
}

type RecordMessage = RecordComputeMessage | RecordFeedMessage;

function receiveRecordMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: RecordMessage,
): Promise<void> {
  const access = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  switch (message.type) {
    case "record/compute":
      return RecordOps.compute(access, Date.now());
    case "record/feed":
      return RecordFeed.step(access, Date.now());
  }
}

const recordPolicies: Queue.Policies<RecordMessage> = {
  "record/compute": {
    kind: "may-be-dropped",
    why: "A derived index, rebuilt from git: a lost pass leaves the record at its last tip until the next branch update arms another (a mark older than a minute is taken as lost and replaced). The engine's record pass 1; a directory batch for the logins authors and @names name 1, and for the owner's agents of bare @names 1.",
    cost: 3,
  },
  "record/feed": {
    kind: "may-be-dropped",
    why: "The marks it reads stay until a step tells them: a lost step leaves them for the next pass that marks a decision to arm again (a mark older than a minute is taken as lost and replaced). One directory batch for the `for:` names of at most FEED_PATHS decisions 1, and for the owner's agents of bare names 1; the Inbox deliveries go through the outbox.",
    cost: 2,
  },
};

export type { RecordMessage as Message };
export { receiveRecordMessage as receive, recordPolicies as policies };
