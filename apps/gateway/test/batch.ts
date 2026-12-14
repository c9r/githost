// A queue batch as the runtime hands one to a consumer, for tests that drive a consumer directly.
// Each message records what the consumer did with it: `acked`, and `retried` (the options it
// retried with, or null).
import type {
  Message,
  MessageBatch,
  QueueRetryOptions,
} from "@cloudflare/workers-types";

/** A message that remembers whether it was acked or retried. */
export type FakeMessage<T> = Message<T> & {
  acked: boolean;
  retried: QueueRetryOptions | null;
};

export function fakeMessage<T>(body: T, attempts = 1): FakeMessage<T> {
  const m: FakeMessage<T> = {
    id: crypto.randomUUID(),
    timestamp: new Date(),
    body,
    attempts,
    acked: false,
    retried: null,
    ack() {
      m.acked = true;
    },
    retry(o?: QueueRetryOptions) {
      m.retried = o ?? {};
    },
  };
  return m;
}

/** A batch of `messages` (or of bodies, each made a fresh message) from `queue`. */
export function fakeBatch<T>(
  queue: string,
  messages: readonly (FakeMessage<T> | Message<T>)[],
): MessageBatch<T> {
  return {
    queue,
    messages,
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    ackAll() {
      for (const m of messages) m.ack();
    },
    retryAll(o?: QueueRetryOptions) {
      for (const m of messages) m.retry(o);
    },
  };
}

/** A batch of fresh messages carrying `bodies`. */
export const batchOf = <T>(queue: string, bodies: readonly T[]) =>
  fakeBatch(
    queue,
    bodies.map((b) => fakeMessage(b)),
  );
