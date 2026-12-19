// The ratelimit aspect's memory (MECHANISMS.md §0, rule 3): an Account's buckets, its leases on its
// owner's shared bucket, the secondary limit's last hour of writes, and its caps as read once a
// wake. None of it is a row: a charge reads and writes nothing. Each Account enforces its own limits
// alone (an agent's share of its owner's bucket is a lease the owner's Account granted), so no other
// object or isolate relies on what's here.
//
// An eviction forgets it, and the next request starts a fresh window: that errs generous, at most
// once per wake, which nobody notices (product requirements, "How fresh, how exact, how long"). A
// lease is the exception: the owner's bucket, whose object its agents keep awake, goes on counting
// what an evicted agent lost. So an agent leases about what it uses (ratelimit-ops.ts leaseWant).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Rate from "@githost/lib/ratelimit";

/** A primary window: its end, epoch seconds, and what's been used of it. */
interface RateWindow {
  readonly reset: number;
  readonly used: number;
}

/** An agent's lease on its owner's shared bucket for one resource. */
interface RateLeaseHeld {
  /** The owner's window this lease is in, epoch seconds. */
  readonly reset: number;
  /** Requests the owner's Account granted in that window, of which `used` are spent. */
  readonly granted: number;
  readonly used: number;
  /** The owner's bucket as the last answer saw it, for a refusal's headers. */
  readonly ownerLimit: number;
  readonly ownerUsed: number;
  /** When it last asked, epoch seconds: after an empty answer it waits a minute. */
  readonly askedAt: number;
}

/** One Account object's rate state, held for the life of its wake. */
interface RateMemory {
  /** By bucket name: Rate.bucketOf's, or "owner:<resource>" at an owner's Account. */
  readonly buckets: Map<string, RateWindow>;
  readonly leases: Map<"core" | "graphql", RateLeaseHeld>;
  /** Content-creating writes' times, ms, oldest first: at most the hour's limit of them. */
  readonly writes: number[];
  /** The caps (null: the defaults), read from RateCap once a wake; undefined until then. */
  caps: Rate.Caps | null | undefined;
}

/** What the ratelimit ops work on: the Account's SQL (for its caps) and its memory. */
interface RateStore {
  readonly sql: SqlStorage;
  readonly rate: RateMemory;
}

/** Past this many buckets, a new window sweeps out the lapsed ones (a token's own come and go). */
const SWEEP_AT = 32;

function emptyRateMemory(): RateMemory {
  return { buckets: new Map(), leases: new Map(), writes: [], caps: undefined };
}

/** A bucket's window, or undefined. */
function windowOf(memory: RateMemory, bucket: string): RateWindow | undefined {
  return memory.buckets.get(bucket);
}

/** Set a bucket's window, sweeping out lapsed ones once there are many. */
function setWindow(
  memory: RateMemory,
  bucket: string,
  window: RateWindow,
  nowS: number,
): void {
  if (!memory.buckets.has(bucket) && memory.buckets.size >= SWEEP_AT)
    for (const [name, held] of memory.buckets)
      if (held.reset <= nowS) memory.buckets.delete(name);
  memory.buckets.set(bucket, window);
}

/** Drop the writes at or before `before`. */
function pruneWrites(memory: RateMemory, before: number): void {
  let lapsed = 0;
  while (
    lapsed < memory.writes.length &&
    (memory.writes[lapsed] ?? 0) <= before
  )
    lapsed++;
  if (lapsed > 0) memory.writes.splice(0, lapsed);
}

/** The writes after `after`, and the oldest of them (null: none). */
function countWrites(
  memory: RateMemory,
  after: number,
): { readonly count: number; readonly first: number | null } {
  let count = 0;
  let first: number | null = null;
  for (let i = memory.writes.length - 1; i >= 0; i--) {
    const at = memory.writes[i] ?? 0;
    if (at <= after) break;
    count++;
    first = at;
  }
  return { count, first };
}

/** Record a write at `at` (never before the last: the clock is the object's own). */
function addWrite(memory: RateMemory, at: number): void {
  const last = memory.writes[memory.writes.length - 1];
  memory.writes.push(last !== undefined && last > at ? last : at);
}

export type {
  RateLeaseHeld as LeaseHeld,
  RateMemory as Memory,
  RateStore as Store,
  RateWindow as Window,
};
export {
  addWrite,
  countWrites,
  emptyRateMemory as empty,
  pruneWrites,
  setWindow,
  windowOf,
};
