// The actor queue's types (program projects/platform/notebooks/do-convention.md §2, do-actor-plan.md).
//
// Only work that must be ordered or scheduled goes on a Domain's queue; requests stay off it. A
// message is a pointer: `type` is `<aspect>/<action>`, `key` names what it's about (a repository, a
// stream, a job), and the work itself is rows in the aspect's own tables, read from the aspect's own
// cursor when the message runs. So at most one message per (type, key) waits unclaimed, and a cause
// while one waits coalesces into it (queue-sql.ts enqueue) without losing anything.

/** A message on a Domain's queue: its type is `<aspect>/<action>`. */
export interface Message {
  readonly type: string;
}

/** Lower runs first. */
export const PRIORITY_FOREGROUND = 0;
export const PRIORITY_BACKGROUND = 1;

/** How a failed message is tried again: doubling from baseMs to capMs (retention.ts retryAfter). */
export interface Retry {
  readonly baseMs: number;
  readonly capMs: number;
}

/** A minute to an hour: the default for a message type that doesn't say. */
export const RETRY_DEFAULT: Retry = { baseMs: 60_000, capMs: 3_600_000 };

/**
 * One message type, as the aspect that owns it declares it. The comment on each declaration says
 * whether it's ordered or scheduled, and why (do-convention.md §2).
 */
export interface MessageType<M extends Message, C> {
  /** What it's about: at most one unclaimed message per key waits. */
  readonly key: (m: M) => string;
  /** The most subrequests one receive may make; the drain runs it only when that much is left. */
  readonly cost: number;
  readonly retry?: Retry;
  readonly priority?: number;
  /** Do the work. Throws to be tried again later; anything it enqueues runs after it. */
  readonly receive: (ctx: C, m: M) => Promise<void> | void;
}

/**
 * A Domain's message types, by type string. Each aspect exports its part, and the composer spreads
 * them into one (backend-actor's union and prefix dispatch, as a table the drain reads).
 */
export type MessageTypes<C> = Readonly<Record<string, MessageType<never, C>>>;

/** A message type, its receive checked against the message shape it takes. */
export function messageType<M extends Message, C>(
  t: MessageType<M, C>,
): MessageType<never, C> {
  return t;
}

/** A queued row, claimed by the drain. */
export interface Claimed {
  readonly id: number;
  readonly type: string;
  readonly key: string;
  readonly payload: Message;
  readonly attempts: number;
}
