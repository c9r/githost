// The stream aspect's types: the Account stream (system-design.md), the ordered facts an account
// delivers to its home Tenant: the agent's owner's Tenant for an agent, its own for a person or an
// organization. The events are repo's (Tenant.Ingest.AccountEvent); this aspect numbers them,
// keeps them until acked, and delivers them in order.
import type { Ingest } from "@githost/repo/tenant";

/** Most events one delivery carries (repo's MAX_DELIVER_EVENTS). */
const MAX_DELIVER = 100;

/** An Account event before the stream numbers it: what an aspect records. */
type StreamFact = Ingest.AccountEvent extends infer E
  ? E extends Ingest.AccountEvent
    ? Omit<E, "seq" | "at">
    : never
  : never;

/** The cursor: the last seq given out, the last acked, and when the queued delivery is due. */
interface StreamCursor {
  readonly lastSeq: number;
  readonly acked: number;
  readonly dueAt: number | null;
}

/** How one delivery went: all acked, more to send, or the call failed (it stays queued). */
type StreamDelivered = "done" | "more" | "failed";

export type {
  StreamFact as Fact,
  StreamCursor as Cursor,
  StreamDelivered as Delivered,
};
export { MAX_DELIVER };
