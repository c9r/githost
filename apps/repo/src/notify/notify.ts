// The notify aspect's contract (program notebooks/notify-at-ingest.md, event-path.md piece D):
// when an issue or pull request event is appended to Repo's log, its recipients are computed in
// that transaction, and each one's notification is put on Repo's outbox for that principal's
// Inbox. The outbox (piece A) numbers each destination's events and sends them; the recorder only
// puts, and makes no call.
import type * as Inbox from "../inbox/inbox.ts";

/** A notification on its way to one Inbox, before the outbox gives it its seq. */
interface NotifyItem {
  readonly type: "inbox/delivery";
  readonly at: number;
  readonly delivery: Inbox.Delivery;
}

/**
 * The outbox as the recorder writes it: `dest` is `inbox:<accountId>`. Piece A's writer appends
 * to `replication_out` in the caller's transaction; tests give a fake.
 */
interface NotifyOutbox {
  put(dest: string, item: NotifyItem): void;
}

/** The Inbox destination of an account. */
function inboxDest(accountId: number): string {
  return "inbox:" + String(accountId);
}

/** Who an event notifies, and why: one reason per account. */
type Recipients = ReadonlyMap<number, Inbox.Reason>;

export type { NotifyItem as Item, NotifyOutbox as Outbox, Recipients };
export { inboxDest };
