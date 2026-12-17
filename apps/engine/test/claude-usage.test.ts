// claude-usage.ts: what a call to Claude used, read from its answer as it passes, streamed or whole.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reading } from "../src/claude-usage.ts";

const encoder = new TextEncoder();

/** A body that comes in these pieces, split wherever they say. */
function body(pieces: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const p of pieces) controller.enqueue(encoder.encode(p));
      controller.close();
    },
  });
}

const sse = (type: string, data: unknown): string =>
  "event: " + type + "\ndata: " + JSON.stringify(data) + "\n\n";

const START = sse("message_start", {
  type: "message_start",
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [],
    usage: {
      input_tokens: 12,
      cache_creation_input_tokens: 300,
      cache_read_input_tokens: 4000,
      cache_creation: {
        ephemeral_5m_input_tokens: 100,
        ephemeral_1h_input_tokens: 200,
      },
      output_tokens: 1,
    },
  },
});
const TEXT = sse("content_block_delta", {
  type: "content_block_delta",
  index: 0,
  delta: { type: "text_delta", text: 'a "message_delta" in the text' },
});
const DELTA = sse("message_delta", {
  type: "message_delta",
  delta: { stop_reason: "end_turn" },
  usage: { output_tokens: 57 },
});
const STOP = sse("message_stop", { type: "message_stop" });

const USED = {
  model: "claude-opus-5-5",
  input: 12,
  output: 57,
  cacheCreation: 300,
  cacheRead: 4000,
  cacheCreation1h: 200,
};

void describe("what a call to Claude used", () => {
  void it("is read from a streamed answer, which passes on unchanged", async () => {
    const whole = START + TEXT + DELTA + STOP;
    // Split mid-line and mid-character, as the network would.
    const cut = [7, 40, 200, whole.length - 5];
    const pieces = [0, ...cut].map((at, i) => whole.slice(at, cut[i]));
    const r = reading(body(pieces), "text/event-stream; charset=utf-8");
    assert.equal(await new Response(r.body).text(), whole);
    assert.deepEqual(await r.used, USED);
  });

  void it("counts the last usage a stream gives, which holds the counts so far", async () => {
    const more = sse("message_delta", {
      type: "message_delta",
      usage: { output_tokens: 90, input_tokens: 12 },
    });
    const r = reading(body([START, DELTA, more]), "text/event-stream");
    await new Response(r.body).text();
    assert.deepEqual(await r.used, { ...USED, output: 90 });
  });

  void it("is read from a whole answer", async () => {
    const message = JSON.stringify({
      id: "msg_2",
      model: "claude-haiku-5-5",
      content: [{ type: "text", text: "hi" }],
      usage: { input_tokens: 5, output_tokens: 3 },
    });
    const r = reading(
      body([message.slice(0, 10), message.slice(10)]),
      "application/json",
    );
    assert.equal(await new Response(r.body).text(), message);
    assert.deepEqual(await r.used, {
      model: "claude-haiku-5-5",
      input: 5,
      output: 3,
      cacheCreation: 0,
      cacheRead: 0,
      cacheCreation1h: 0,
    });
  });

  void it("still counts what a stream cut off had used", async () => {
    const r = reading(body([START, TEXT, TEXT]), "text/event-stream");
    const reader = r.body.getReader();
    await reader.read();
    await reader.cancel();
    assert.deepEqual(await r.used, { ...USED, output: 1 });
  });

  void it("reckons a stream cut off before its end from the text it streamed, and says it didn't end", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const open = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const r = reading(open, "text/event-stream");
    const reader = r.body.getReader();
    for (const piece of [START, TEXT, TEXT]) {
      controller?.enqueue(encoder.encode(piece));
      await reader.read();
    }
    await reader.cancel();
    // Two deltas of 29 characters: 58, at three a token.
    assert.deepEqual(await r.used, { ...USED, output: 20 });
    assert.equal(await r.ended, false);
  });

  void it("says a stream read to its message_stop ended, its counts Claude's own", async () => {
    const r = reading(body([START, TEXT, DELTA, STOP]), "text/event-stream");
    await new Response(r.body).text();
    assert.deepEqual(await r.used, USED);
    assert.equal(await r.ended, true);
  });

  void it("is nothing for an answer that says nothing of a model", async () => {
    for (const [text, type] of [
      ["not json", "application/json"],
      ['{"usage":{"input_tokens":1}}', "application/json"],
      [TEXT + STOP, "text/event-stream"],
    ] as const) {
      const r = reading(body([text]), type);
      await new Response(r.body).text();
      assert.equal(await r.used, undefined);
    }
  });
});
