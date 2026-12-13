// The event path's shards (ARCHITECTURE.md "Queues"): N `events` queues and N `index` queues, a
// tenant's events always in the same pair, so one queue's limit (5,000 messages a second) bounds a
// shard rather than the instance, and a busy tenant fills its own shard, not everyone's.
//
// EVENT_SHARDS (a var, default 1) is N. Shard 0 is `EVENTS` / `INDEX_QUEUE` on `<prefix>-events` /
// `<prefix>-index`; shard i > 0 is `EVENTS_i` / `INDEX_QUEUE_i` on `<prefix>-events-i` /
// `<prefix>-index-i` (scripts/selfhost/render.ts shardTemplate writes them). Only the outbox
// (events/emit.ts) and the router (events/queue.ts) choose a shard; every other queue is single.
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

/** A message's key: its repository's tenant and owner, or its organization's. */
export function keyOf(b: QueueBody): ShardKey {
  if (b.repo !== null)
    return { tenant: b.repo.tenant, login: b.repo.full_name.split("/")[0]! };
  return { tenant: b.organization.tenant, login: b.organization.login };
}

type Producer = Queue<QueueBody> | undefined;

/** A queue producer bound by a name Env doesn't list (`EVENTS_1`), if it's bound. */
function producer(env: Env, name: string): Producer {
  const q: unknown = Reflect.get(env, name);
  return typeof q === "object" && q !== null && "sendBatch" in q
    ? (q as Queue<QueueBody>)
    : undefined;
}

/** Shard i's `events` producer. */
export const eventsQueue = (env: Env, i: number): Producer =>
  i === 0 ? env.EVENTS : producer(env, `EVENTS_${i}`);

/** Shard i's `index` producer. */
export const indexQueue = (env: Env, i: number): Producer =>
  i === 0 ? env.INDEX_QUEUE : producer(env, `INDEX_QUEUE_${i}`);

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
