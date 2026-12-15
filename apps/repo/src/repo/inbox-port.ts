// What the Repo Domain needs of a principal's Inbox: its stream's delivery, one DO subrequest to the
// Inbox inside the repo Worker, made through the Inbox's client with a service claim repo mints
// (ports.ts). The shapes are the Inbox stream's own (inbox/stream/stream.ts), so nothing is translated.
import type * as Stream from "../inbox/stream/stream.ts";
import type * as Repo from "./repo.ts";

interface InboxPort {
  /**
   * `POST /replication/deliver`: a batch of this repository's notifications for `accountId`. 410
   * `stream-superseded` for an epoch the Inbox has moved past.
   */
  deliver(accountId: Repo.AccountId, body: Stream.Body): Promise<Stream.Answer>;
}

export type { InboxPort as Port };
