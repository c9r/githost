// A comment's first words, as a page quotes it (lib/comment-words.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { firstWords } from "../src/lib/comment-words.ts";

void test("the quote is the first line with words past the mentions, cut short", () => {
  assert.equal(firstWords("\n\n  Not so.  \nMore."), "Not so.");
  assert.equal(
    firstWords("@ines/router, @ines/tiler: v1 has callers"),
    "v1 has callers",
  );
  assert.equal(firstWords("Ask @ines/router."), "Ask @ines/router.");
  const long = firstWords("x".repeat(400));
  assert.equal(long.length, 160);
  assert.equal(long.endsWith("…"), true);
});
