// The replication aspect's contract (program event-path.md, piece A): Repo's ordered streams to the
// places that keep a copy of what happens in it: the payer's Tenant (directory, feed, reviews), and
// each notified principal's Inbox (notify at ingest, piece D). Each destination has its own
// contiguous seq, so the receiver's ack and resendFrom need nothing of Repo's own log.
import type * as Notify from "../notify/notify.ts";
import type * as Ingest from "../tenant/ingest/ingest.ts";

/** An event as recorded for the Tenant: its shape, before its seq and time. */
type Outgoing = Ingest.RepoEvent extends infer E
  ? E extends Ingest.RepoEvent
    ? Omit<E, "seq" | "at">
    : never
  : never;

/** What a destination's rows hold before their seq: the Tenant's events, or an Inbox's notifications. */
type Body = Outgoing | Notify.OutboxItem;

type DestKind = "tenant" | "inbox";

/**
 * A stream's destination at the repository's transfer generation: the payer's Tenant
 * (`id` its tenantId), or a principal's Inbox (`id` its accountId).
 */
interface Dest {
  readonly kind: DestKind;
  readonly id: number;
  readonly epoch: number;
}

/**
 * A stored event this version can't read, such as one an earlier version wrote and this one no longer
 * has. It's sent as it was stored: the destination refuses it and acks past it, so what follows arrives.
 */
interface Unread {
  readonly seq: number;
  readonly [field: string]: unknown;
}

/** How a delivery went: all acked, more to send now, or failed (retried with backoff). */
type Delivered = "done" | "more" | "failed";

/** At most this many events, and about this many bytes, in one delivery: one subrequest. */
const MAX_DELIVER_EVENTS = 100;
const MAX_DELIVER_BYTES = 240_000;

/** A feed payload larger than this is sent without its fields: the feed keeps the event, not its body. */
const MAX_FEED_PAYLOAD = 16_000;

/** The destination's key: `tenant:12@3`, `inbox:44@0`. */
function destKey(d: Dest): string {
  return d.kind + ":" + String(d.id) + "@" + String(d.epoch);
}

export type { Body, Outgoing, Dest, DestKind, Delivered, Unread };
export { MAX_DELIVER_BYTES, MAX_DELIVER_EVENTS, MAX_FEED_PAYLOAD, destKey };
