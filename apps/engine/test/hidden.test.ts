// Words taken out of an answer as it streams (hidden.ts).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import * as Hidden from "../src/hidden.ts";

async function hidden(
  response: Response,
  texts: readonly string[],
): Promise<Response> {
  const answer = await Hidden.hidden(
    response,
    texts,
    () => new TransformStream(),
  );
  assert.ok(answer !== undefined);
  return answer;
}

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
      const answer = await hidden(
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
      await (
        await hidden(new Response(inChunks(bytes, 4096)), WORDS)
      ).arrayBuffer(),
    );
    const want = Buffer.from(bytes);
    want.fill("*", 150_000, 150_000 + (WORDS[0] ?? "").length);
    assert.ok(got.equals(want));
  });

  void it("holds a chunk's trailing bytes until the next, so a word across the join is caught", async () => {
    // Split "made-up-key-012" | "3456789": neither chunk has the word, the two together do.
    const answer = await hidden(
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("x made-up-key-012"));
            c.enqueue(new TextEncoder().encode("3456789 y"));
            c.close();
          },
        }),
      ),
      WORDS,
    );
    assert.equal(await answer.text(), "x ********************** y");
  });
});
