// A push's engine call, held to progress (src/git/git-service.ts watched): abandoned once it goes
// the stall time without taking a chunk or answering, never while the body moves. The clock is the
// test's own, moved only once the call has taken what it was sent, so a slow machine changes nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STALLED, watched } from "../src/git/git-service.ts";

const STALL_MS = 1_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A body sent by hand: `send` resolves once the call has taken the chunk. */
function byHand(): {
  readonly body: ReadableStream<Uint8Array>;
  readonly send: () => Promise<void>;
  readonly end: () => Promise<void>;
  readonly read: (body: ReadableStream<Uint8Array>) => Promise<number>;
} {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let taken = 0;
  let tell = (): void => {};
  return {
    body: readable,
    send: async () => {
      const took = new Promise<void>((resolve) => {
        tell = resolve;
      });
      await writer.write(new Uint8Array([1]));
      await took;
    },
    end: () => writer.close(),
    read: async (body) => {
      for await (const _ of body) {
        taken += 1;
        tell();
      }
      return taken;
    },
  };
}

describe("watched", () => {
  it("lets a call whose body keeps moving take longer than the stall time", async () => {
    const { body, send, end, read } = byHand();
    const got = watched(body, read, STALL_MS);
    // Each chunk just inside the stall time; six of them are well past it.
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(STALL_MS - 1);
      await send();
    }
    vi.advanceTimersByTime(STALL_MS - 1);
    await end();
    expect(await got).toBe(6);
  });

  it("abandons a call that stops taking its body, and stops the body", async () => {
    let cancel = (): void => {};
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
      },
      cancel,
    });
    const got = watched(body, () => new Promise<number>(() => {}), STALL_MS);
    vi.advanceTimersByTime(STALL_MS);
    expect(await got).toBe(STALLED);
    await cancelled;
  });

  it("abandons a call that took its body and never answers", async () => {
    const { body, send, end, read } = byHand();
    let done = (): void => {};
    const all = new Promise<void>((resolve) => {
      done = resolve;
    });
    const got = watched(
      body,
      async (passed) => {
        await read(passed);
        done();
        return new Promise<number>(() => {});
      },
      STALL_MS,
    );
    await send();
    await end();
    await all;
    vi.advanceTimersByTime(STALL_MS);
    expect(await got).toBe(STALLED);
  });
});
