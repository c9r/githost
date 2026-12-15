// A push's engine call held to progress (src/push-deadline.ts). githost.ai, 2026-12-15: the engine
// took a push and never answered (its egress call had no timeout), and the push hung 51 minutes,
// until the client was killed. Here the engine is a stand-in that takes the body and never answers:
// the call is abandoned after the stall time, with the push's command list read on the way, so git
// hears a refusal naming its refs. A slow push that keeps moving is never cut short.
import { describe, expect, it } from "vitest";
import { watchedEngineCall } from "../src/push-deadline";
import { pkt } from "../src/wire";

const enc = new TextEncoder();
const ZERO = "0".repeat(40);
const NEW = "1".repeat(40);

/** A push's body: the command list, then the start of a pack. */
function pushBody(): Uint8Array {
  const lines = [
    pkt(`${ZERO} ${NEW} refs/heads/main\0report-status side-band-64k\n`),
    pkt(`${ZERO} ${NEW} refs/heads/next\n`),
    enc.encode("0000PACK\0\0\0\x02\0\0\0\x01"),
  ];
  const out = new Uint8Array(lines.reduce((n, l) => n + l.length, 0));
  lines.reduce((at, l) => (out.set(l, at), at + l.length), 0);
  return out;
}

/** A body that sends `chunks`, `gapMs` apart, then ends. */
function trickle(
  chunks: Uint8Array[],
  gapMs: number,
): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      if (i > 0) await new Promise((r) => setTimeout(r, gapMs));
      const next = chunks[i++];
      if (next === undefined) c.close();
      else c.enqueue(next);
    },
  });
}

describe("a push's engine call", () => {
  it("is abandoned when the engine takes the body and never answers, naming the push's refs", async () => {
    let aborted = false;
    const started = Date.now();
    const got = await watchedEngineCall(
      trickle([pushBody()], 0),
      async (body, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        // The engine reads the whole body, then never answers.
        await body.pipeTo(new WritableStream());
        return new Promise<string>(() => {});
      },
      200,
    );
    expect("stalled" in got).toBe(true);
    if (!("stalled" in got)) return;
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(got.commands?.commands.map((c) => c.ref)).toEqual([
      "refs/heads/main",
      "refs/heads/next",
    ]);
    expect(got.commands?.capabilities).toContain("report-status");
  });

  it("is abandoned when the engine stops taking the body", async () => {
    const got = await watchedEngineCall(
      trickle([pushBody(), new Uint8Array(8)], 0),
      async (body) => {
        // One chunk read, then nothing more: the client's next chunk waits forever.
        await body.getReader().read();
        return new Promise<string>(() => {});
      },
      200,
    );
    expect("stalled" in got).toBe(true);
  });

  it("lets a slow push that keeps moving finish, however long it takes in all", async () => {
    const chunks = [
      pushBody(),
      ...Array.from({ length: 8 }, () => new Uint8Array(1024)),
    ];
    const started = Date.now();
    const got = await watchedEngineCall(
      // Each chunk inside the stall time, the whole well past it.
      trickle(chunks, 100),
      async (body) => {
        await body.pipeTo(new WritableStream());
        return "stored";
      },
      300,
    );
    expect(Date.now() - started).toBeGreaterThan(600);
    expect(got).toEqual({ ok: "stored" });
  });

  it("passes the engine's own failure through", async () => {
    await expect(
      watchedEngineCall(trickle([pushBody()], 0), async () => {
        throw new Error("engine unavailable");
      }),
    ).rejects.toThrow("engine unavailable");
  });
  // githost.ai, 2026-12-15: the watch made a push's body chunked on its way to the engine, and
  // the engine's server left an unread chunked body's end in the connection, which turned the next
  // call on it into a bare 400 (crates/engine keepalive_tests). A declared length goes on with the
  // body: the engine is sent exactly that many bytes, and a body that falls short fails the call
  // rather than reaching the engine as a different request.
  it("sends a declared body on with its length, and fails one that falls short", async () => {
    const body = pushBody();
    const got = await watchedEngineCall(
      trickle([body.subarray(0, 10), body.subarray(10)], 0),
      async (sent) => new Uint8Array(await new Response(sent).arrayBuffer()),
      1_000,
      body.length,
    );
    expect("ok" in got && got.ok).toEqual(body);
    const short = watchedEngineCall(
      trickle([body.subarray(0, 10)], 0),
      async (sent) => new Response(sent).arrayBuffer(),
      1_000,
      body.length,
    );
    await expect(short).rejects.toThrow();
  });
});
