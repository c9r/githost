// base64url and UTF-8 lengths (src/bytes.ts): what tokens and seals carry, and the unit their caps
// count in.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { b64url, unb64url, utf8Length } from "../src/bytes.ts";

void describe("b64url", () => {
  void it("round-trips any bytes, unpadded, in the URL alphabet", () => {
    for (const length of [0, 1, 2, 3, 4, 31, 32, 64, 20_000]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + 11) % 256);
      const text = b64url(bytes);
      assert.match(text, /^[A-Za-z0-9_-]*$/);
      assert.deepEqual(unb64url(text), bytes);
    }
  });

  void it("refuses what isn't base64url", () => {
    for (const text of ["a+b", "a/b", "ab==", "a b", "!"])
      assert.equal(unb64url(text), undefined, text);
  });
});

void describe("utf8Length", () => {
  void it("counts UTF-8 bytes as TextEncoder does, without encoding", () => {
    const encoder = new TextEncoder();
    for (const text of [
      "",
      "main",
      "é€😀",
      "\ud800",
      "a\udc00b",
      "😀".repeat(100) + "€",
    ])
      assert.equal(
        utf8Length(text),
        encoder.encode(text).length,
        JSON.stringify(text),
      );
  });
});
