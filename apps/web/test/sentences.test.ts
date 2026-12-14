// A status line as whole sentences (lib/sentences.ts): never cut mid-sentence without saying so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { wholeSentences } from "../src/lib/sentences.ts";

void test("a line cut by a soft wrap ends at its last whole sentence", () => {
  assert.equal(
    wholeSentences(
      "The date is open; the rest is close. The front page's tiles are",
    ),
    "The date is open; the rest is close.",
  );
});

void test("a line that ends is kept, and one with no sentence end says it goes on", () => {
  assert.equal(wholeSentences("Done. "), "Done.");
  assert.equal(wholeSentences("Shipping soon"), "Shipping soon…");
});
