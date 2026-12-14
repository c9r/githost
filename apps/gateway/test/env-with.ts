// The test pool's `env` with some bindings replaced by small fakes, for tests that drive a
// consumer or a function of `Env` directly. A fake has only what the code under test calls of its
// binding, so it is a supertype of the real one; `Fakes` refuses a fake the real binding wouldn't
// satisfy (a wrong name or a method the binding doesn't have). What it can't check is that the
// code calls nothing more: TypeScript types a generic spread as an intersection, so the result
// passes as a SearchEnv (an `Env` with search's one more optional queue). A call to a method the
// fake leaves out fails the test at run time, which is where a test fake's gap belongs.
import { env } from "cloudflare:test";
import type { Readers } from "../src/events/feed";
import type { SearchEnv } from "../src/search/seam";
import type { Tenant } from "../src/tenant";

type Fakes<F> = {
  [K in keyof F]: K extends keyof SearchEnv
    ? [NonNullable<SearchEnv[K]>] extends [F[K]]
      ? F[K]
      : never
    : never;
};

export function envWith<F extends object>(fakes: F & Fakes<F>): SearchEnv {
  return { ...env, ...fakes };
}

/**
 * The test pool's env with bindings Env doesn't name: an event shard's `EVENTS_1`,
 * `NOTIFY_DELIVER_1` and the like, found by name at run time (src/events/shards.ts). Unchecked, as those are.
 */
export function envPlus(extra: Record<string, unknown>): SearchEnv {
  return Object.assign({ ...env }, extra);
}

/** A directory that knows no one (D1's withSession → batch). */
export const NO_DIRECTORY: {
  withSession(): {
    prepare(query: string): { bind(): unknown };
    batch(statements: unknown[]): Promise<{ results: unknown[] }[]>;
  };
} = {
  withSession: () => ({
    prepare: () => ({ bind: () => ({}) }),
    batch: async () => [{ results: [] }, { results: [] }],
  }),
};

export type ReaderItems = Parameters<Tenant["readersOf"]>[0];

// The fakes below are typed by the methods the code under test calls (method syntax, so a real
// binding satisfies the type: envWith checks it).
export type TenantFake = {
  idFromName(name: string): unknown;
  get(id: unknown): { readersOf(xs: ReaderItems): Promise<Readers> };
};
export type QueueFake<T> = { sendBatch(xs: { body: T }[]): Promise<unknown> };

/** A TENANT namespace whose every stub answers readersOf with `answer`. */
export const tenantAnswering = (
  answer: (xs: ReaderItems) => Readers,
): TenantFake => ({
  idFromName: () => "i",
  get: () => ({ readersOf: async (xs) => answer(xs) }),
});

/** A queue that keeps what is sent to it. */
export const sink = <T>(into: T[]): QueueFake<T> => ({
  sendBatch: async (xs) => void into.push(...xs.map((x) => x.body)),
});

/** A whole Queue (for a host that holds one, not an Env) whose sendBatch is `onBatch`. */
export const fakeQueue = <T>(
  onBatch: (bodies: T[]) => Promise<void>,
): Queue<T> => {
  const metrics = { backlogCount: 0, backlogBytes: 0 };
  return {
    metrics: async () => metrics,
    send: async (body) => {
      await onBatch([body]);
      return { metadata: { metrics } };
    },
    sendBatch: async (xs) => {
      await onBatch([...xs].map((x) => x.body));
      return { metadata: { metrics } };
    },
  };
};
