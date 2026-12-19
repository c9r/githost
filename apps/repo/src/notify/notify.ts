// The notify aspect's contract (program notebooks/notify-at-ingest.md, event-path.md piece D):
// when an issue or pull request event is appended to Repo's log, its recipients are computed in
// that transaction, and each one's notification is put on Repo's outbox for that principal's
// Inbox. The outbox (piece A) numbers each destination's events and sends them; the recorder only
// puts, and makes no call.
import type * as Inbox from "../inbox/inbox.ts";

/** A notification on its way to one Inbox, before the outbox gives it its seq. */
interface NotifyDelivery {
  readonly type: "inbox/delivery";
  readonly at: number;
  readonly delivery: Inbox.Delivery;
}

/** The principal's copy of a watch here follows the Repo's (watches-ops.ts), on the same stream. */
interface NotifyWatchPut {
  readonly type: "inbox/watch-put";
  readonly at: number;
  readonly watch: Inbox.WatchCopy;
}

interface NotifyWatchDelete {
  readonly type: "inbox/watch-delete";
  readonly at: number;
  readonly watch: Inbox.WatchCopyRef;
}

/** The account watches this repository, or stopped (subscriptions-ops.ts): its Inbox's copy follows. */
interface NotifySubscription {
  readonly type: "inbox/subscription-put" | "inbox/subscription-delete";
  readonly at: number;
  readonly repoId: number;
  /** When the watch began; for a delete, the newest one it ends. `at` is when this was sent. */
  readonly since: number;
}

type NotifyItem =
  | NotifyDelivery
  | NotifyWatchPut
  | NotifyWatchDelete
  | NotifySubscription;

/** A decision held by one principal, or no longer (decisions-feed.ts), on its way to their Inbox. */
interface DecisionItem {
  readonly type: "inbox/decision";
  readonly at: number;
  readonly decision: Inbox.DecisionEntry;
}

/** What an Inbox's stream carries. */
type OutboxItem = NotifyItem | DecisionItem;

/**
 * The outbox as the recorder writes it: `dest` is `inbox:<accountId>`. The items go with their
 * event's log row, in the caller's transaction (replication-ops.ts); tests give a fake.
 */
interface NotifyOutbox {
  put(dest: string, item: OutboxItem): void;
}

/** The Inbox destination of an account. */
function inboxDest(accountId: number): string {
  return "inbox:" + String(accountId);
}

/** Who an event notifies, and why: one reason per account. */
type Recipients = ReadonlyMap<number, Inbox.Reason>;

/** Whom the teams a write mentions hold: the first page, and what's left to tell from the queue. */
interface TeamMentions {
  readonly members: readonly number[];
  /** The teams to go on with, past account `after`; null when `members` is all of them. */
  readonly rest: {
    readonly slugs: readonly string[];
    readonly after: number;
  } | null;
}

export type {
  TeamMentions,
  DecisionItem,
  NotifyItem as Item,
  NotifyDelivery as DeliveryItem,
  NotifyOutbox as Outbox,
  OutboxItem,
  Recipients,
};
/**
 * How many of an item's earlier commenters one write tells. As on GitHub, everyone who took part
 * hears what follows: the first page with the event, each later one a notify/participant-page.
 */
const PARTICIPANT_PAGE = 25;

export { PARTICIPANT_PAGE, inboxDest };
