// Words taken out of an answer as it streams (hidden.ts).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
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
  void it("passes a slow stream's first bytes straight through when no encoding is declared", async () => {
    // An event stream or long poll sends its headers, then its first bytes a long time later. With no
    // encoding to decide, hidden() must not gather any bytes first: the first chunk has to reach the
    // program as soon as the service sends it, even when it's shorter than a compression mark.
    let release = (): void => {};
    const rest = new Promise<void>((r) => {
      release = r;
    });
    let sentFirst = false;
    const body = new ReadableStream({
      async pull(c) {
        if (!sentFirst) {
          sentFirst = true;
          c.enqueue(new TextEncoder().encode("hi\n")); // three bytes, under any mark
          return;
        }
        await rest; // the remainder comes only once the test allows it
        c.close();
      },
    });
    const answer = await hidden(new Response(body), WORDS);
    const reader = answer.body?.getReader();
    assert.ok(reader !== undefined);
    const first = await reader.read(); // must resolve before `release` is called
    const chunk = first.value as Uint8Array | undefined;
    assert.ok(chunk !== undefined);
    assert.equal(new TextDecoder().decode(chunk), "hi\n");
    release();
    await reader.cancel();
  });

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

  // A body that reaches the scrubber still compressed, split however the service and network chose. A
  // declared encoding we can undo is undone whatever the first chunk's size; one we can't, or a chain, is
  // refused. Nothing searched while compressed — that is how the key would get out (keys-lead, 2026-12-15).
  const KEY = WORDS[0] ?? "";
  const PLAIN = `{"token":"${KEY}","pad":"${"filler ".repeat(60)}"}`;
  const streamOf = (chunks: readonly Uint8Array[]): ReadableStream =>
    new ReadableStream({
      start(c) {
        for (const chunk of chunks) c.enqueue(chunk);
        c.close();
      },
    });
  const gzipLabel = (body: Uint8Array, encoding: string): Response =>
    new Response(streamOf([body]), {
      headers: { "content-encoding": encoding },
    });

  void describe("a body still compressed when it arrives", () => {
    void it("undoes gzip and hides the key however the first chunk is sized", async () => {
      const body = new Uint8Array(gzipSync(PLAIN));
      for (const chunks of [
        [body], // one chunk
        [body.subarray(0, 1), body.subarray(1)], // first chunk one byte: the gzip mark isn't whole yet
        [new Uint8Array(0), body], // first chunk empty
        [body.subarray(0, 1), new Uint8Array(0), body.subarray(1)], // a byte, then nothing, then the rest
      ]) {
        const out = await hidden(
          new Response(streamOf(chunks), {
            headers: { "content-encoding": "gzip" },
          }),
          WORDS,
        );
        const text = await out.text();
        assert.ok(!text.includes(KEY), "the key got out");
        assert.ok(
          text.includes("*".repeat(KEY.length)),
          "the key wasn't starred",
        );
      }
    });

    void it("hides the key at every split of the gzip bytes", async () => {
      const body = new Uint8Array(gzipSync(PLAIN));
      for (let size = 1; size <= body.length; size++) {
        const chunks: Uint8Array[] = [];
        for (let i = 0; i < body.length; i += size)
          chunks.push(body.subarray(i, i + size));
        const split = await hidden(
          new Response(streamOf(chunks), {
            headers: { "content-encoding": "gzip" },
          }),
          WORDS,
        );
        assert.ok(
          !(await split.text()).includes(KEY),
          "leak at split " + String(size),
        );
      }
    });

    void it("refuses a chain of encodings rather than search the inner one compressed", async () => {
      const twice = new Uint8Array(gzipSync(gzipSync(PLAIN)));
      const brThenGzip = new Uint8Array(brotliCompressSync(gzipSync(PLAIN)));
      for (const [body, ce] of [
        [twice, "gzip, gzip"],
        [brThenGzip, "br, gzip"],
      ] as const)
        assert.equal(
          await Hidden.hidden(
            gzipLabel(body, ce),
            WORDS,
            () => new TransformStream(),
          ),
          undefined,
          ce,
        );
    });

    void it("refuses a gzip label whose bytes aren't gzip", async () => {
      assert.equal(
        await Hidden.hidden(
          gzipLabel(new TextEncoder().encode(PLAIN), "gzip"),
          WORDS,
          () => new TransformStream(),
        ),
        undefined,
      );
    });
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
