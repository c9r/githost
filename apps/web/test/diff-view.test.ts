// How a reader asked to see a diff (lib/diff-view.ts): the address decides what's drawn, and the
// remembered choice only ever sends them on to an address that says it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chosenBack, diffView, withWhitespace } from "../src/lib/diff-view.ts";

const at = (path: string) => new URL(`https://githost.test${path}`);

void test("the address decides: w=1 hides, w=0 shows, whatever was remembered", () => {
  assert.deepEqual(diffView(at("/a/b/pull/3/files?w=1"), undefined), {
    hidden: true,
    redirect: null,
  });
  assert.deepEqual(diffView(at("/a/b/pull/3/files?w=1"), "0"), {
    hidden: true,
    redirect: null,
  });
  assert.deepEqual(diffView(at("/a/b/pull/3/files?w=0"), "1"), {
    hidden: false,
    redirect: null,
  });
});

void test("an address that doesn't say is the remembered choice: shown as it is, or sent on to w=1", () => {
  assert.deepEqual(diffView(at("/a/b/commit/c"), undefined), {
    hidden: false,
    redirect: null,
  });
  assert.deepEqual(diffView(at("/a/b/commit/c"), "0"), {
    hidden: false,
    redirect: null,
  });
  assert.deepEqual(diffView(at("/a/b/pull/3/files?page=2"), "1"), {
    hidden: true,
    redirect: "/a/b/pull/3/files?page=2&w=1",
  });
});

void test("a link keeps what it says and says the choice: w=1, or no w at all", () => {
  assert.equal(
    withWhitespace("/a/b/compare/x...y?file=src%2Fa.ts#files-h", true),
    "/a/b/compare/x...y?file=src%2Fa.ts&w=1#files-h",
  );
  assert.equal(
    withWhitespace("/a/b/compare/x...y?w=1&file=a#files-h", false),
    "/a/b/compare/x...y?file=a#files-h",
  );
  assert.equal(withWhitespace("/a/b/pull/3/files", false), "/a/b/pull/3/files");
  assert.equal(
    withWhitespace("/a/b/pull/3/files?w=0", true),
    "/a/b/pull/3/files?w=1",
  );
});

void test("the switch goes back only to a path on this site", () => {
  assert.equal(chosenBack("/a/b/commit/c?w=1", false), "/a/b/commit/c");
  assert.equal(chosenBack("/a/b/commit/c", true), "/a/b/commit/c?w=1");
  for (const away of [
    "https://elsewhere.test/",
    "//elsewhere.test/x",
    "/\\elsewhere.test",
    "",
    null,
  ])
    assert.equal(chosenBack(away, false), "/");
});
