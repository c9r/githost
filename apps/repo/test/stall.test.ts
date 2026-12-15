// A push's engine call, held to progress (src/git/git-service.ts watched): abandoned once it goes
// the stall time without taking a chunk or answering, never while the body moves.
import { describe, expect, it } from "vitest";
import { STALLED, watched } from "../src/git/git-service.ts";

const chunks = (n: number, everyMs: number): ReadableStream<Uint8Array> => {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      await new Promise((r) => setTimeout(r, everyMs));
      if (sent === n) c.close();
      else {
        sent += 1;
        c.enqueue(new Uint8Array([sent]));
      }
    },
  });
};

describe("watched", () => {
  it("lets a call whose body keeps moving take longer than the stall time", async () => {
    const got = await watched(
      chunks(6, 15),
      async (body) => (await new Response(body).arrayBuffer()).byteLength,
      40,
    );
    expect(got).toBe(6);
  });

  it("abandons a call that stops taking its body, and stops the body", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const got = await watched(body, () => new Promise<number>(() => {}), 30);
    expect(got).toBe(STALLED);
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelled).toBe(true);
  });

  it("abandons a call that took its body and never answers", async () => {
    const got = await watched(
      chunks(2, 1),
      async (body) => {
        await new Response(body).arrayBuffer();
        return new Promise<number>(() => {});
      },
      30,
    );
    expect(got).toBe(STALLED);
  });
});
