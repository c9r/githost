// The engine client's bounded JSON read: a code action's answer past the cap is refused, whether its
// length is declared or only seen as it streams, and one within it parses.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jsonWithin } from "../src/engine-client.ts";

const streamed = (chunks: string[]): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(new TextEncoder().encode(x));
        c.close();
      },
    }),
    { headers: { "content-type": "application/json" } },
  );

void describe("jsonWithin", () => {
  void it("parses an answer within the cap", async () => {
    assert.deepEqual(await jsonWithin(streamed(['{"a":', "[1,2]}"]), 64), {
      a: [1, 2],
    });
  });

  void it("refuses a declared length past the cap before reading", async () => {
    const res = new Response("[]", {
      headers: { "content-length": "100", "content-type": "application/json" },
    });
    await assert.rejects(jsonWithin(res, 64), { status: 502 });
  });

  void it("refuses a stream once it crosses the cap, counting every byte", async () => {
    const chunk = "x".repeat(40);
    await assert.rejects(jsonWithin(streamed(['"', chunk, chunk, '"']), 64), {
      status: 502,
    });
    // Exactly at the cap is within it.
    const at = '"' + "y".repeat(62) + '"';
    assert.equal(await jsonWithin(streamed([at]), 64), "y".repeat(62));
  });
});
