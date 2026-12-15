// Page numbers: what a list that counts skips, and what one that can't refuses.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { limitOf, spanOf } from "../src/page.ts";

void describe("a page asked by its number", () => {
  void it("passes over the pages before it, by the list's own page size", () => {
    assert.deepEqual(spanOf({}), { limit: 30, skip: 0 });
    assert.deepEqual(spanOf({ page: 3 }), { limit: 30, skip: 60 });
    assert.deepEqual(spanOf({ page: 2, limit: 50 }), { limit: 50, skip: 50 });
  });

  void it("reaches the 10,000th item, or the list's own depth, and says so past it", () => {
    assert.equal(spanOf({ page: 101, limit: 100 }).skip, 10_000);
    assert.throws(() => spanOf({ page: 102, limit: 100 }), /first 10,000/);
    assert.throws(() => spanOf({ page: 12, limit: 100 }, 1_000), /first 1,000/);
    assert.throws(() => spanOf({ page: 0 }), /1 or more/);
    assert.throws(() => spanOf({ page: -1 }), /1 or more/);
  });

  void it("is refused by a list that can't count, whose first page would pass for it", () => {
    assert.equal(limitOf({ page: 1 }), 30);
    assert.throws(() => limitOf({ page: 2 }), /Link/);
  });
});
