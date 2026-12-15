// The replication aspect's contract (program event-path.md, piece A): Repo's ordered streams to the
// places that keep a copy of what happens in it. Today that's the payer's Tenant (directory, feed,
// reviews); the Inbox joins as a second kind with notify (piece D, plat-md). Each destination has
// its own contiguous seq, so the receiver's ack and resendFrom need nothing of Repo's own log.
import type * as Ingest from "../tenant/ingest/ingest.ts";

/** An event as recorded for a destination: the Tenant's shape, before its seq and time. */
type Outgoing = Ingest.RepoEvent extends infer E
  ? E extends Ingest.RepoEvent
    ? Omit<E, "seq" | "at">
    : never
  : never;

type DestKind = "tenant";

/** A stream's destination: the payer's Tenant at the repository's transfer generation. */
interface Dest {
  readonly kind: DestKind;
  readonly id: number;
  readonly epoch: number;
}

/** How a delivery went: all acked, more to send now, or failed (retried with backoff). */
type Delivered = "done" | "more" | "failed";

/** At most this many events, and about this many bytes, in one delivery: one subrequest. */
const MAX_DELIVER_EVENTS = 100;
const MAX_DELIVER_BYTES = 240_000;

/** A feed payload larger than this is sent without its fields: the feed keeps the event, not its body. */
const MAX_FEED_PAYLOAD = 16_000;

/** The destination's key: `tenant:12@3`. */
function destKey(d: Dest): string {
  return d.kind + ":" + String(d.id) + "@" + String(d.epoch);
}

export type { Outgoing, Dest, DestKind, Delivered };
export { MAX_DELIVER_BYTES, MAX_DELIVER_EVENTS, MAX_FEED_PAYLOAD, destKey };
