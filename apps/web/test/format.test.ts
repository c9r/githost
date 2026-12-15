// Dates in the UI are American English with an explicit locale (the owner's rule), never the
// runtime's default.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  longDate,
  moment,
  refName,
  relative,
  relativeWords,
  shortRef,
} from "../src/lib/format.ts";

const dec3 = Date.UTC(2026, 11, 3, 14, 3);

void test("long dates are American English: December 3, 2026", () => {
  assert.equal(longDate(dec3), "December 3, 2026");
  assert.equal(longDate(Date.UTC(2026, 0, 31, 23, 59)), "January 31, 2026");
});

void test("past a month, a relative time is the site's day", () => {
  // The year only when it isn't the current one (design-head, 2026-12-15).
  assert.equal(relative(dec3, dec3 + 40 * 86_400_000), "Dec 3, 2026");
  assert.equal(relative(Date.UTC(2026, 9, 6, 9), dec3), "Oct 6");
});

void test("a moment reads as people read dates: Nov 24, 2026, 11:00 UTC", () => {
  assert.equal(moment(Date.UTC(2026, 10, 24, 11)), "Nov 24, 2026, 11:00 UTC");
  assert.equal(moment(dec3), "Dec 3, 2026, 14:03 UTC");
});

void test("a relative time's number and unit never part at a line's end", () => {
  const hour = 3_600_000;
  assert.equal(relative(dec3 - 5 * 24 * hour, dec3), "5 d ago");
  assert.equal(relative(dec3 - 2 * hour, dec3), "2 h ago");
  assert.equal(relative(dec3 - 10 * 60_000, dec3), "10 min ago");
  assert.equal(relativeWords(dec3 - 24 * hour, dec3), "1 day ago");
});

void test("a future time reads forward, not as just now", () => {
  const dec3 = Date.UTC(2026, 11, 3);
  const hour = 3_600_000;
  assert.equal(relative(dec3 + 30 * 1000, dec3), "just now");
  assert.equal(relative(dec3 + 10 * 60_000, dec3), "in 10 min");
  assert.equal(relative(dec3 + 5 * 24 * hour, dec3), "in 5 d");
  assert.equal(relativeWords(dec3 + 29 * 24 * hour, dec3), "in 29 days");
  assert.equal(relativeWords(dec3 + 24 * hour, dec3), "in 1 day");
  assert.equal(relative(dec3 + 40 * 24 * hour, dec3), "Jan 12, 2027");
});

void test("a ref's short name is what git takes back; its label is for reading", () => {
  // The branch picker links tags by short name: `refs/tags/tag v1` was a 404.
  assert.equal(shortRef("refs/tags/v1"), "v1");
  assert.equal(shortRef("refs/tags/deployed/x/1"), "deployed/x/1");
  assert.equal(shortRef("refs/heads/main"), "main");
  assert.equal(refName("refs/tags/v1"), "tag v1");
});
