// The event path's shards (ARCHITECTURE.md "Queues"): N copies of every queue an event passes
// through, a tenant's events always in the same copy of each, so one queue's limit (5,000 messages
// a second) bounds a shard rather than the instance, and a busy tenant fills its own shard, not
// everyone's.
//
// EVENT_SHARDS (a var, default 1) is N. Shard 0 of each queue is its plain binding (`EVENTS` on
// `<prefix>-events`, `NOTIFY_DELIVER` on `<prefix>-notify-deliver`, …); shard i > 0 is
// `<BINDING>_i` on `<queue>-i` (scripts/selfhost/render.ts shardTemplate writes them for SHARDED).
// The outbox (events/emit.ts) picks a tenant's shard; the router and every consumer after it send
// on to their own shard's queues (shardOfQueue of the batch they're draining), and the Repo DO's
// direct sends pick its tenant's. An Inbox's `wake` sends go to its own shard (wakeQueue), and each
// shard's consumers give up to that shard's `dead` (`<prefix>-dead-i`).
import type { Env } from "../env";
import type { QueueBody } from "./emit";

/** N, from EVENT_SHARDS: a whole number ≥ 1, anything else reads as 1. */
export function shardCount(env: Pick<Env, "EVENT_SHARDS">): number {
  const n = Number(env.EVENT_SHARDS ?? "1");
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/** What picks a shard: the tenant, or for a DO from before tenants, its owner's login. */
export interface ShardKey {
  tenant?: number | undefined;
  login: string;
}

/** FNV-1a over the login's UTF-16 code units: stable across isolates and deploys. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** The shard of a key among n: the tenant's id mod n, or the owner login's hash mod n. */
export function shardOf(key: ShardKey, n: number): number {
  if (n <= 1) return 0;
  return key.tenant !== undefined
    ? key.tenant % n
    : hash(key.login.toLowerCase()) % n;
}

/** A repository's key: its tenant, and its owner's login. */
export const repoKey = (r: {
  tenant?: number | undefined;
  full_name: string;
}): ShardKey => ({ tenant: r.tenant, login: r.full_name.split("/")[0]! });

/** A message's key: its repository's tenant and owner, or its organization's. */
export function keyOf(b: QueueBody): ShardKey {
  if (b.repo !== null) return repoKey(b.repo);
  return { tenant: b.organization.tenant, login: b.organization.login };
}

type Producer = Queue<QueueBody> | undefined;

/** Shard i's `events` producer. */
export const eventsQueue = (env: Env, i: number): Producer =>
  shardQueue(env, "EVENTS", i);

/** Shard i's `index` producer. */
export const indexQueue = (env: Env, i: number): Producer =>
  shardQueue(env, "INDEX_QUEUE", i);

/** The queues that are sharded, each with a copy per shard (scripts/selfhost/render.ts SHARDED). */
export type Sharded =
  | "EVENTS"
  | "INDEX_QUEUE"
  | "CI_QUEUE"
  | "COLLAB_QUEUE"
  | "NOTIFY_QUEUE"
  | "NOTIFY_DELIVER"
  | "HOOKS_QUEUE"
  | "HOOK_DELIVERIES"
  | "PUSHED_QUEUE"
  | "SEARCH_INDEX"
  | "WAKE";

/**
 * Shard i's producer for `binding`. Past the events and index pair (which must be bound), an
 * unbound copy falls back to shard 0's: every consumer takes any tenant's messages, so a
 * deployment that declares fewer copies loses throughput, never messages.
 */
export function shardQueue<
  E extends Partial<Record<Sharded, unknown>>,
  K extends Sharded,
>(env: E, binding: K, i: number): E[K] | undefined {
  const zero = env[binding];
  if (i === 0) return zero;
  const q: unknown = Reflect.get(env, `${binding}_${i}`);
  if (sameKind(q, zero)) return q;
  return binding === "EVENTS" || binding === "INDEX_QUEUE" ? undefined : zero;
}

/** A bound queue producer, taken to be shard 0's kind (its copies are declared alike). */
const sameKind = <T>(q: unknown, _zero: T): q is T =>
  typeof q === "object" && q !== null && "sendBatch" in q;

/** The producer for `binding` in the shard of the batch being drained (`batch.queue`). */
export const sameShard = <
  E extends Partial<Record<Sharded, unknown>>,
  K extends Sharded,
>(
  env: E,
  binding: K,
  queue: string,
): E[K] | undefined => shardQueue(env, binding, shardOfQueue(queue));

/** The producer for `binding` in a key's shard (a tenant's, for sends outside the queues). */
export const keyedQueue = <
  E extends Partial<Record<Sharded, unknown>> & Pick<Env, "EVENT_SHARDS">,
  K extends Sharded,
>(
  env: E,
  binding: K,
  key: ShardKey,
): E[K] | undefined => shardQueue(env, binding, shardOf(key, shardCount(env)));

/**
 * An agent's `wake` producer: the shard of its Inbox DO's id (hashed), not its tenant's, since an
 * agent works across tenants. The id is the Inbox's own, so the shard stays as long as the Inbox
 * does: across a login rename once Inboxes are named by account id. Nothing relies on the order of
 * an agent's wake messages (the Account compares their `at`), so the shard is only for spread.
 */
export const wakeQueue = <
  E extends Partial<Record<Sharded, unknown>> & Pick<Env, "EVENT_SHARDS">,
>(
  env: E,
  inbox: string,
): E["WAKE"] | undefined => keyedQueue(env, "WAKE", { login: inbox });

/** A DO outbox's `events` queue (events/emit.ts OutboxHost): its key's shard's. */
export const eventsFor =
  (env: Env) =>
  (key: ShardKey): Producer =>
    eventsQueue(env, shardOf(key, shardCount(env)));

/** The shard a queue's name says it is: `-<i>` at its end (after any `-preview`), else 0. */
export function shardOfQueue(queue: string): number {
  const m = /-(\d+)$/.exec(queue.replace(/-preview$/, ""));
  return m === null ? 0 : Number(m[1]);
}
