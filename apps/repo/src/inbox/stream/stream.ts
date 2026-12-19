// The stream aspect's contract (program notebooks/notify-at-ingest.md): a Repo's notifications for
// this principal, and the decisions its record asks of them, delivered in seq order through Repo's per-destination outbox (event-path.md, A)
// with `POST /replication/deliver`. The wire is the Tenant's (tenant/ingest/ingest.ts): a batch
// that follows on is applied in one transaction and acked; a resend at or below the ack is acked
// again; a batch past the next seq is answered `resendFrom`, and nothing of it is applied.
import type { Unread } from "../../replication/replication.ts";
import type * as Inbox from "../inbox.ts";

/**
 * Whose stream: a repository's, at an epoch (its transfer generation; absent on the wire means 0).
 * A newer epoch restarts the stream at seq 1; an older one is answered 410 `stream-superseded`,
 * which the sender takes as "drop this destination" (as the Tenant's ingest does).
 */
interface StreamRef {
  readonly kind: "repo";
  readonly id: number;
  readonly epoch: number;
}

/** One notification for this principal, at its place in the stream. */
interface DeliveryEvent {
  readonly seq: number;
  readonly at: number;
  readonly type: "inbox/delivery";
  readonly delivery: Inbox.Delivery;
}

/** The principal's copy of one of this repository's watches, put (the Repo's watches-ops.ts). */
interface WatchPutEvent {
  readonly seq: number;
  readonly at: number;
  readonly type: "inbox/watch-put";
  readonly watch: Inbox.WatchCopy;
}

/** The principal's copy of one of this repository's watches, removed. */
interface WatchDeleteEvent {
  readonly seq: number;
  readonly at: number;
  readonly type: "inbox/watch-delete";
  readonly watch: Inbox.WatchCopyRef;
}

/** The principal watches this repository, or stopped (the Repo's subscriptions-ops.ts). */
interface SubscriptionEvent {
  readonly seq: number;
  readonly at: number;
  readonly type: "inbox/subscription-put" | "inbox/subscription-delete";
  readonly repoId: number;
  /** When the watch began; for a delete, the newest one it ends. */
  readonly since: number;
}

/** One event of the stream, at its place. */
/**
 * One decision held by this principal, or no longer (open false), from the repository's decisions
 * feed (decisions-feed.ts): applied by its `v` per (repository, path), as `POST /feed` applies it.
 */
interface DecisionEvent {
  readonly seq: number;
  readonly at: number;
  readonly type: "inbox/decision";
  readonly decision: Inbox.DecisionEntry;
}

type StreamEvent =
  | DeliveryEvent
  | WatchPutEvent
  | WatchDeleteEvent
  | SubscriptionEvent
  | DecisionEvent;

/** The most events one batch carries (the sender's cap; more is refused 413). */
const MAX_STREAM_EVENTS = 100;

interface StreamBody {
  readonly stream: StreamRef;
  /** In seq order, contiguous. */
  readonly events: readonly (StreamEvent | Unread)[];
}

/** As the Tenant answers: `acked` (with seqs it couldn't apply), or where to resend from. */
type StreamAnswer =
  | { readonly acked: number; readonly refused: readonly number[] }
  | { readonly resendFrom: number };

export type {
  StreamRef as Ref,
  StreamEvent as Event,
  DeliveryEvent,
  WatchPutEvent,
  WatchDeleteEvent,
  DecisionEvent,
  StreamBody as Body,
  StreamAnswer as Answer,
};
export { MAX_STREAM_EVENTS as MAX_EVENTS };
