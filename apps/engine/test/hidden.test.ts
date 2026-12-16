// Words taken out of an answer as it streams (hidden.ts).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { hidden } from "../src/hidden.ts";

const WORDS = [
  "made-up-key-0123456789",
  "bWFkZS11cC1rZXktMDEyMzQ1",
  "AAAAAAAAAB",
];

function inChunks(bytes: Uint8Array, size: number): ReadableStream {
  return new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += size)
        c.enqueue(bytes.slice(i, i + size));
      c.close();
    },
  });
}

void describe("an answer with words taken out", () => {
  void it("has none of them and is as long, wherever the chunks break", async () => {
    const text = `${WORDS[0]}.${WORDS[1]}${WORDS[0]} AAAAAAAAAAAAAB made-up-key-01 ${WORDS[2]}made-up-ke`;
    const want = WORDS.reduce(
      (t, w) => t.replaceAll(w, "*".repeat(w.length)),
      text,
    );
    for (let size = 1; size <= text.length; size++) {
      const answer = hidden(
        new Response(inChunks(new TextEncoder().encode(text), size)),
        WORDS,
      );
      assert.equal(await answer.text(), want, "chunks of " + String(size));
    }
  });

  void it("leaves everything else exactly as it was", async () => {
    const bytes = randomBytes(300_000);
    bytes.write(WORDS[0] ?? "", 150_000);
    const got = Buffer.from(
      await hidden(new Response(inChunks(bytes, 4096)), WORDS).arrayBuffer(),
    );
    const want = Buffer.from(bytes);
    want.fill("*", 150_000, 150_000 + (WORDS[0] ?? "").length);
    assert.ok(got.equals(want));
  });

  void it("passes on what can't be a word at once", async () => {
    const { readable, writable } = new TransformStream<
      Uint8Array,
      Uint8Array
    >();
    const reader = hidden(new Response(readable), WORDS).body?.getReader();
    const writer = writable.getWriter();
    void writer.write(new TextEncoder().encode("data: hello ma"));
    const first: unknown = (await reader?.read())?.value;
    assert.ok(first instanceof Uint8Array);
    assert.equal(new TextDecoder().decode(first), "data: hello ");
    void writer.close();
  });

  void it("keeps its length, unless it was compressed", () => {
    const of = (headers: Record<string, string>) =>
      hidden(new Response(null, { headers }), WORDS).headers;
    assert.equal(of({ "content-length": "12" }).get("content-length"), "12");
    const packed = of({ "content-length": "12", "content-encoding": "gzip" });
    assert.equal(packed.get("content-length"), null);
    assert.equal(of({ "x-a": WORDS[0] ?? "" }).get("x-a"), "*".repeat(22));
  });
});
