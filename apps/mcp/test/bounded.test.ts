// The cap on every answer mcp reads (src/transport/bounded.ts; program tests/parity/authority.ts
// A-677): main's 8 MiB, refused with 413 and never read whole.
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import { boundedResponse, MAX_INNER } from "../src/transport/bounded.ts";

/** A body of `n` bytes in 1 MiB chunks, with no declared length, counting what was read. */
function streamed(n: number): {
  body: ReadableStream<Uint8Array>;
  read: () => number;
} {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= n) return c.close();
      const k = Math.min(1 << 20, n - sent);
      sent += k;
      c.enqueue(new Uint8Array(k));
    },
  });
  return { body, read: () => sent };
}

describe("an answer mcp reads", () => {
  it("passes a WebSocket upgrade as it is, its socket with it", async () => {
    const pair = new WebSocketPair();
    const upgrade = new Response(null, { status: 101, webSocket: pair[0] });
    const r = await boundedResponse(upgrade, MAX_INNER);
    expect(r.status).toBe(101);
    expect(r.webSocket).toBe(pair[0]);
  });

  it("passes whole at the cap, with its status and headers", async () => {
    const r = await boundedResponse(
      new Response(JSON.stringify({ a: 1 }), {
        status: 201,
        headers: { "x-k": "v" },
      }),
      MAX_INNER,
    );
    expect(r.status).toBe(201);
    expect(r.headers.get("x-k")).toBe("v");
    expect(await r.json()).toEqual({ a: 1 });
    const s = streamed(MAX_INNER);
    expect(
      (
        await (
          await boundedResponse(new Response(s.body), MAX_INNER)
        ).arrayBuffer()
      ).byteLength,
    ).toBe(MAX_INNER);
  });

  it("is refused with 413 when it declares more than the cap, before any byte is read", async () => {
    const s = streamed(MAX_INNER + 1);
    const res = new Response(s.body, {
      headers: { "content-length": String(MAX_INNER + 1) },
    });
    const error = await boundedResponse(res, MAX_INNER).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 413 });
    expect(s.read()).toBeLessThanOrEqual(1 << 20);
  });

  it("is refused with 413 at the first chunk past the cap when it declares nothing, and read no further", async () => {
    const s = streamed(64 << 20);
    const error = await boundedResponse(new Response(s.body), MAX_INNER).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ status: 413 });
    expect(s.read()).toBeLessThanOrEqual(MAX_INNER + (2 << 20));
  });
});
