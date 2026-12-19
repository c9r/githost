// A Domain's actor queue: types (the owner's backend-actor; program
// projects/platform/notebooks/do-convention.md §2, notes/review-domain-module-2026-12-14.md).
//
// Only work that must be ordered or scheduled goes on the queue; requests stay off it. Producers
// enqueue synchronously, in the transaction of the change that causes the work; the alarm is the
// only consumer, one message at a time, so queued work never interleaves with other queued work.
//
// Queued work coalesces (MECHANISMS.md rule 6): one row waits per message, its type and payload, not
// one per trigger, so a trigger while one like it waits writes nothing (enqueue keeps the latest time
// asked for, and the message runs again then if it ran before it). A trigger while one like it runs
// runs it again after. The alarm is the queue's only consumer, so a claim is in memory: a message
// costs its insert and its delete, and attempts are written only when it fails. Where work must not
// pile up across payloads, the owning aspect's own row holds a mark ("wake due at", or dirty beside
// its cursor): a cause sets it and ensures its one message. A may-be-dropped handler clears or advances its mark in its first
// transaction, before any await that can fail (architect, lead, 2026-12-14): a mark cleared only with
// the work stays set when the message is dropped, every later cause then sees it set, and the work
// never runs again. A must-not-be-lost handler never throws, and manages its mark with its job.
// A saga is one message, pointing at a job row in its aspect that records the parts done; its parts
// are never messages of their own.
//
// Handlers are built not to fail repeatedly (the owner's rule): a may-be-dropped one's throw is
// consent to be dropped. A receiver that throws holds its message's lane (its aspect, the type before
// the slash) through its attempts with backoff: nothing else in that lane runs meanwhile, the other
// lanes go on, and at its last attempt a may-be-dropped message is dropped and logged loudly. Order holds within an aspect, never across aspects:
// a handler that needs another aspect's work done first re-reads it, or is enqueued by it.
// So every message type declares its kind:
// - may be dropped: losing it costs nothing the next cause won't redo (a pointer behind a cursor, a
//   report the next supersedes); its receiver may throw;
// - must not be lost: its receiver never lets a throw out. It records each failure in its own rows
//   and arranges its own continuation (a scheduled successor, or advancing past an item recorded as
//   refused). A throw from it is a bug, bounded but never a loss: past its attempts it's kept, off its
//   lane's hold, tried again every few hours and logged STUCK each time (queue-ops.ts STUCK_HOLD_MS),
//   until the deploy that fixes it runs it.
// A deterministic failure (a bad payload, a broken invariant, one bad item) is checked for or
// recorded as refused, never thrown. Receivers re-read what they depend on rather than assuming an
// earlier message ran.
//
// At least once: a receiver's writes commit at each of its awaits, and its message is deleted after
// it returns, so an invocation that dies in between runs the message again. Every receiver reaches
// the same end when run twice, and each Domain's tests show it.
//
// Versions (do-convention.md §2): a gradual deploy or a rollback runs old code on messages new code
// enqueued. So a new type's receiver ships one deploy before anything produces it, and a type is
// retired only after its producers have been gone a deploy.
//
// Unknown types: every receiver's dispatch over its union ends in `default: return
// unknownMessage(message)`, so a type left out of a switch doesn't compile, and one stored that the
// running code doesn't know (a rollback, or a type retired too soon) throws UnknownQueueMessage. The
// drain keeps such a message, never drops it: it waits UNKNOWN_HOLD_MS at a time off its lane's
// hold, logged NEVER RUNS each look, until code that knows it is deployed. A deliberately retired type
// is not left to that: the change that removes it carries a migration deleting its queued rows.

import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { RowCeiling } from "./route-table.ts";

/** Lower runs first. A closed set: the claim reads one head per priority. */
const QUEUE_PRIORITY_FOREGROUND = 0;
const QUEUE_PRIORITY_BACKGROUND = 1;
/** After everything else: work that waits for a burst to settle. */
const QUEUE_PRIORITY_IDLE = 2;
const QUEUE_PRIORITIES = [
  QUEUE_PRIORITY_FOREGROUND,
  QUEUE_PRIORITY_BACKGROUND,
  QUEUE_PRIORITY_IDLE,
] as const;
type QueuePriority = (typeof QUEUE_PRIORITIES)[number];

/** A queued message: discriminated on `type`, `<aspect>/<action>`. */
interface QueueMessage {
  readonly type: `${string}/${string}`;
}

/** A message's address in the queue: its type and its payload as stored, and its place, for logs. */
interface QueueMessageRef {
  readonly type: string;
  readonly key: string;
  readonly messageId: number;
}

/**
 * A claimed message: its address, its payload, its failures so far (with this attempt, on a retried
 * alarm), and what it was asked for: when it was claimed, and a later time to run again by.
 */
interface QueueClaimed<M extends QueueMessage> extends QueueMessageRef {
  readonly type: M["type"];
  readonly attempts: number;
  readonly payload: M;
  readonly priority: QueuePriority;
  readonly claimedAt: number;
  readonly latest: number | null;
  /** When the hold it had ends (one that failed before), or null. */
  readonly heldUntil: number | null;
}

/** Where a message waits: its priority, and when it's due (now when undefined). */
interface QueueEnqueueParams {
  readonly priority: QueuePriority;
  readonly scheduled?: number | undefined;
}

/**
 * How a throwing message is tried: `attempts` in all, the wait after each failure doubling from
 * baseMs up to capMs (the drain's retryAfter parameter).
 */
interface QueueRetry {
  readonly attempts: number;
  readonly baseMs: number;
  readonly capMs: number;
}

/**
 * One policy for every type: 6 attempts from 2 s, doubling (about two minutes, as Cloudflare's own
 * alarm retries). Only unexpected failures throw, and a bug doesn't fix itself in an hour.
 */
const QUEUE_RETRY: QueueRetry = { attempts: 6, baseMs: 2_000, capMs: 60_000 };

/** Whether losing a message costs anything the next cause won't redo. */
type QueueKind = "may-be-dropped" | "must-not-be-lost";

/** What the drain needs of a message type, declared beside it. */
interface QueueTypePolicy {
  readonly kind: QueueKind;
  /** Why it's that kind, and why it's queued at all (ordered or scheduled): read in review. */
  readonly why: string;
  /** The most subrequests one receive may make: the drain runs it only when that much is left. */
  readonly cost: number;
  /**
   * The rows one receive reads and writes at most, its delete from the queue included (route-table's
   * RowCeiling). Required of every type tests/system/rows.test.ts sees run.
   */
  readonly rows?: RowCeiling | undefined;
  /** Undefined: QUEUE_RETRY. A type that needs another says why in `why`. */
  readonly retry?: QueueRetry | undefined;
}

/**
 * Every message type of a Domain, to its policy. Keyed by the Domain's message union's `type`s, so a
 * type without a policy (an aspect left out of the composer) doesn't compile.
 */
type QueuePolicies<M extends QueueMessage> = {
  readonly [T in M["type"]]: QueueTypePolicy;
};

/** What the queue's ops need of a Domain's Context (backend-types): its storage, and the running message's abort. */
interface QueueContext {
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  activeStream: AbortController | undefined;
}

/** What a receiver runs with: the Domain's Context (the Domain's own ContextAccess satisfies it). */
interface QueueReceiveAccess<C extends QueueContext> {
  readonly context: C;
}

/** A message whose type its receiver doesn't know: the drain keeps it (never drops it), loudly. */
class UnknownQueueMessage extends Error {
  override readonly name = "UnknownQueueMessage";
  readonly type: string;
  constructor(type: string) {
    super("Unknown queue message type " + type);
    this.type = type;
  }
}

/**
 * The default of every receiver's dispatch: `message` is `never` there, so a type the switch leaves
 * out is a compile error; a stored one this code doesn't know throws UnknownQueueMessage. A dispatch
 * on something else that's exhaustive (a prefix) passes it, and the message's `type`.
 */
function unknownQueueMessage(message: never, type?: string): never {
  const value: unknown = message;
  throw new UnknownQueueMessage(
    type ??
      (typeof value === "object" && value !== null && "type" in value
        ? String(value.type)
        : String(value)),
  );
}

export type {
  QueuePriority as Priority,
  QueueMessage as Message,
  QueueMessageRef as MessageRef,
  QueueClaimed as Claimed,
  QueueEnqueueParams as EnqueueParams,
  QueueRetry as Retry,
  QueueKind as Kind,
  QueueTypePolicy as TypePolicy,
  QueuePolicies as Policies,
  QueueContext as Context,
  QueueReceiveAccess as ReceiveAccess,
};
export {
  QUEUE_PRIORITY_FOREGROUND as PRIORITY_FOREGROUND,
  QUEUE_PRIORITY_BACKGROUND as PRIORITY_BACKGROUND,
  QUEUE_PRIORITY_IDLE as PRIORITY_IDLE,
  QUEUE_PRIORITIES as PRIORITIES,
  QUEUE_RETRY as RETRY,
  UnknownQueueMessage,
  unknownQueueMessage as unknownMessage,
};
