// The replication aspect's contract (program notebooks/events-log.md): Repo's ordered streams, from
// its log, to the objects that keep a copy of what happens in it: the payer's Tenant (directory,
// feed, reviews), and each notified principal's Inbox. An item's seq comes from its log row, so each
// destination's increase with gaps; the receiver keeps one ack per sender.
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

/** A destination object's kind: the payer's Tenant (by tenantId) or a principal's Inbox (by accountId). */
type DestKind = "tenant" | "inbox";

/** At most this many events, and about this many bytes, in one delivery: one subrequest. */
const MAX_DELIVER_EVENTS = 100;
const MAX_DELIVER_BYTES = 240_000;

/** A feed payload larger than this is sent without its fields: the feed keeps the event, not its body. */
const MAX_FEED_PAYLOAD = 16_000;

export type { Body, Outgoing, DestKind };
export { MAX_DELIVER_BYTES, MAX_DELIVER_EVENTS, MAX_FEED_PAYLOAD };
