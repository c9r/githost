// Dates in the UI are American English with an explicit locale (the owner's rule), never the
// runtime's default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { absolute, longDate, relative } from "../src/lib/format.ts";

const dec3 = Date.UTC(2026, 11, 3, 14, 3);

void test("long dates are American English: December 3, 2026", () => {
  assert.equal(longDate(dec3), "December 3, 2026");
  assert.equal(longDate(Date.UTC(2026, 0, 31, 23, 59)), "January 31, 2026");
});

void test("absolute and older relative times are locale-free ISO", () => {
  assert.equal(absolute(dec3), "2026-12-03 14:03 UTC");
  assert.equal(relative(dec3, dec3 + 40 * 86_400_000), "2026-12-03");
});
