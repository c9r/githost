// A list read forward by repo's cursor pages as the numbered lists did: Newer steps back one page,
// Newest shows from the third page on, and Older carries this page into the trail.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cursorAt, cursorLinks, withCursor } from "../src/lib/cursor-trail.ts";

const href = (c: string | undefined, t: readonly string[]) =>
  withCursor("/o/r/issues?state=open", c, t);
const links = (q: string, next: string | null) =>
  cursorLinks(cursorAt(new URL(`http://x/o/r/issues?${q}`)), next, href);

void test("the first page offers Older only", () => {
  assert.deepEqual(links("", "1.5"), {
    newest: undefined,
    newer: undefined,
    older: "/o/r/issues?state=open&cursor=1.5",
  });
});

void test("the second page steps back to the first, and offers no Newest", () => {
  assert.deepEqual(links("cursor=1.5", "2.9"), {
    newest: undefined,
    newer: "/o/r/issues?state=open",
    older: "/o/r/issues?state=open&cursor=2.9&trail=1.5",
  });
});

void test("the third page steps back one, and offers Newest", () => {
  assert.deepEqual(links("cursor=2.9&trail=1.5", null), {
    newest: "/o/r/issues?state=open",
    newer: "/o/r/issues?state=open&cursor=1.5",
    older: undefined,
  });
});

void test("a cursor that isn't repo's reads as the first page", () => {
  assert.deepEqual(cursorAt(new URL("http://x/?cursor=a%20b&trail=1.5")), {
    cursor: undefined,
    trail: [],
  });
});
