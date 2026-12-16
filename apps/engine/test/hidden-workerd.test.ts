// hidden.ts in the Workers runtime, on the bodies a service actually sends. Two things are being held apart
// here, and getting them confused is the hole keys-door's attacker found:
//
//   - content-encoding is a way of SENDING, to be undone before the answer is searched. The runtime may or
//     may not have undone it already, and the header stays either way, so hidden() decides from the bytes:
//     gzip and zlib/deflate it undoes itself, zstd it refuses, plaintext (a stale header) it searches.
//   - no content-encoding means the bytes ARE the file. Much of what a key fetches is compressed by nature
//     and says nothing of it — an npm tarball is gzip, a wheel a zip, an image layer gzip or zstd — and is
//     checked by a hash of exactly these bytes. hidden() must hand them back untouched, never decode them.
//
// DecompressionStream and FixedLengthStream are the runtime's, so this runs in workerd.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  brotliCompressSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "../../../config/worker-config.ts";

const KEY = "made-up-key-0123456789";
const TEXT = `{"you_sent":"Bearer ${KEY}","padding":"${"x".repeat(400)}"}`;
const HIDDEN = TEXT.replaceAll(KEY, "*".repeat(KEY.length));
// A file a key fetches that doesn't carry the key: ordinary package source, compressed by nature. The
// passthrough cases use it, so "unchanged" means unchanged, not "the key happened not to be inside".
const FILE = `{"name":"some-package","version":"1.2.3","body":"${"a".repeat(400)}"}`;
// A zip's local-file header, which a wheel (.whl) begins with: not gzip, zstd or zlib.
const ZIP = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  gzipSync(FILE),
]);
// A download that does carry the key verbatim, in bytes that aren't text (a leading 0x00 keeps it off every
// decode and search-as-text path): the key must still be starred, to exactly its own length, so the file's
// size stays true even as the key leaves it.
const WITH_KEY = Buffer.concat([
  Buffer.from([0x00, 0x01, 0x02, 0xff]),
  Buffer.from(KEY),
  Buffer.from([0xfe, 0x7f, 0x00]),
]);
const WITH_KEY_HIDDEN = Buffer.concat([
  Buffer.from([0x00, 0x01, 0x02, 0xff]),
  Buffer.from("*".repeat(KEY.length)),
  Buffer.from([0xfe, 0x7f, 0x00]),
]);

type Expect = "scrub" | "unchanged" | "starred" | "refuse";

/**
 * How a service might answer: its content-encoding, the body in that encoding, and what hidden() must do.
 *   scrub     — the bytes are text (or a transfer encoding hidden() undoes); the key comes out starred.
 *   unchanged — the bytes are a file that doesn't carry the key; they come back identical, byte for byte.
 *   starred   — a file that does carry the key verbatim; the key is starred, the length left the same.
 *   refuse    — a declared transfer encoding whose bytes hidden() can't undo, so it won't guess.
 */
const CASES: readonly {
  name: string;
  ce: string;
  body: Buffer;
  expect: Expect;
}[] = [
  // No content-encoding: the bytes are the payload. Text is searched; anything else is passed untouched,
  // even when its own bytes are gzip or zstd — that's a tarball or an image layer, checked by its hash.
  { name: "plain text", ce: "", body: Buffer.from(TEXT), expect: "scrub" },
  {
    name: "a gzip file (.tgz)",
    ce: "",
    body: gzipSync(FILE),
    expect: "unchanged",
  },
  {
    name: "a zstd file (image layer)",
    ce: "",
    body: zstdCompressSync(FILE),
    expect: "unchanged",
  },
  { name: "a zip file (.whl)", ce: "", body: ZIP, expect: "unchanged" },
  // A file that does carry the key verbatim, still scrubbed, with its length kept.
  {
    name: "a binary file carrying the key",
    ce: "",
    body: WITH_KEY,
    expect: "starred",
  },
  // A declared encoding whose bytes agree with the label: the door forced identity, so the service kept it
  // compressed. hidden() undoes the one it knows and searches the text underneath.
  { name: "gzip", ce: "gzip", body: gzipSync(TEXT), expect: "scrub" },
  { name: "gzip, odd case", ce: "GZIP", body: gzipSync(TEXT), expect: "scrub" },
  { name: "x-gzip", ce: "x-gzip", body: gzipSync(TEXT), expect: "scrub" },
  { name: "deflate", ce: "deflate", body: deflateSync(TEXT), expect: "scrub" },
  // A declared encoding hidden() can't undo, or whose bytes don't match the label, or a chain of them:
  // refused, never searched while still compressed.
  { name: "zstd", ce: "zstd", body: zstdCompressSync(TEXT), expect: "refuse" },
  {
    name: "brotli",
    ce: "br",
    body: brotliCompressSync(TEXT),
    expect: "refuse",
  },
  // A gzip label over bytes that aren't gzip: on the egress path this can't be decoded text (identity was
  // asked for), so it's refused rather than searched blind.
  {
    name: "a gzip label over plain bytes",
    ce: "gzip",
    body: Buffer.from(TEXT),
    expect: "refuse",
  },
  // More than one encoding: we'd undo only the outer and search the rest compressed, so refuse the list.
  {
    name: "gzip twice",
    ce: "gzip, gzip",
    body: gzipSync(gzipSync(TEXT)),
    expect: "refuse",
  },
  {
    name: "br then gzip",
    ce: "br, gzip",
    body: brotliCompressSync(gzipSync(TEXT)),
    expect: "refuse",
  },
];

let mf: Miniflare;

before(async () => {
  const built = await build({
    stdin: {
      contents: `import { hidden } from "./hidden.ts";
        export default {
          async fetch(request) {
            const raw = new Uint8Array(await request.arrayBuffer());
            const headers = new Headers();
            const ce = request.headers.get("x-ce");
            if (ce) headers.set("content-encoding", ce);
            const source = new Response(raw, { headers });
            const clean = await hidden(source, ["${KEY}"], (n) => new FixedLengthStream(n));
            return clean ?? new Response("refused", { status: 502 });
          },
        };`,
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    write: false,
  });
  mf = new Miniflare({
    workers: [
      {
        config: {
          name: "hidden",
          compatibilityDate: COMPATIBILITY_DATE,
          manifest: {
            mainModule: "hidden.js",
            modules: {
              "hidden.js": {
                type: "esm",
                contents: built.outputFiles[0]?.text ?? "",
              },
            },
          },
        },
      },
    ],
    cf: false,
    enableDevRegistry: false,
  });
  await mf.ready;
});

after(async () => {
  await mf.dispose();
});

void describe("the bodies a service sends, in the Workers runtime", () => {
  for (const { name, ce, body, expect } of CASES)
    void it(`${expect}: ${name}`, async () => {
      const answer = await mf.dispatchFetch("http://hidden/", {
        method: "POST",
        body: new Uint8Array(body),
        headers: ce === "" ? {} : { "x-ce": ce },
      });
      if (expect === "refuse") {
        assert.equal(answer.status, 502, name);
        await answer.text();
        return;
      }
      assert.equal(answer.status, 200, name);
      const got = Buffer.from(await answer.arrayBuffer());
      if (expect === "scrub") {
        assert.ok(!got.includes(KEY), "the key survived: " + name);
        assert.equal(got.toString(), HIDDEN, name);
        assert.equal(answer.headers.get("content-encoding"), null, name);
      } else if (expect === "starred") {
        // The key is gone, every other byte kept, and the length unchanged (stars are as long as the key).
        assert.ok(!got.includes(KEY), "the key survived: " + name);
        assert.equal(got.length, body.length, name);
        assert.deepEqual(got, WITH_KEY_HIDDEN, name);
      } else {
        // Byte-identical: nothing decoded, nothing starred (the key isn't in these bytes).
        assert.deepEqual(got, body, "the file was altered: " + name);
      }
    });
});
