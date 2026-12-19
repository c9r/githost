// How a reader asked to see a diff (lib/diff-view.ts): the address decides what's drawn, and the
// remembered choices only ever send them on to an address that says them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chosenBack, diffView, withView } from "../src/lib/diff-view.ts";

const at = (path: string) => new URL(`https://githost.test${path}`);
const kept =
  (cookies: Record<string, string>) =>
  (name: string): string | undefined =>
    cookies[name];
const none = kept({});

void test("the address decides: w=1 hides, w=0 shows; diff=split splits, diff=unified doesn't", () => {
  assert.deepEqual(diffView(at("/a/b/pull/3/files?w=1"), none), {
    hidden: true,
    split: false,
    redirect: null,
  });
  assert.deepEqual(
    diffView(
      at("/a/b/pull/3/files?w=0&diff=unified"),
      kept({ githost_diff_w: "1", githost_diff_split: "1" }),
    ),
    { hidden: false, split: false, redirect: null },
  );
  assert.deepEqual(diffView(at("/a/b/commit/c?diff=split"), none), {
    hidden: false,
    split: true,
    redirect: null,
  });
});

void test("what the address doesn't say is the remembered choice: drawn plain, or sent on to say it", () => {
  assert.deepEqual(
    diffView(at("/a/b/commit/c"), kept({ githost_diff_w: "0" })),
    {
      hidden: false,
      split: false,
      redirect: null,
    },
  );
  assert.deepEqual(
    diffView(at("/a/b/pull/3/files?page=2"), kept({ githost_diff_w: "1" })),
    { hidden: true, split: false, redirect: "/a/b/pull/3/files?page=2&w=1" },
  );
  assert.deepEqual(
    diffView(
      at("/a/b/pull/3/files"),
      kept({ githost_diff_w: "1", githost_diff_split: "1" }),
    ),
    { hidden: true, split: true, redirect: "/a/b/pull/3/files?w=1&diff=split" },
  );
});

void test("a choice the address made stays made, whatever else it's sent on to say", () => {
  // w=0 said, split remembered: on to diff=split with w=0 kept, never to a remembered w=1.
  const v = diffView(
    at("/a/b/commit/c?w=0"),
    kept({ githost_diff_w: "1", githost_diff_split: "1" }),
  );
  assert.deepEqual(v, {
    hidden: false,
    split: true,
    redirect: "/a/b/commit/c?w=0&diff=split",
  });
  assert.deepEqual(
    diffView(
      at(v.redirect!),
      kept({ githost_diff_w: "1", githost_diff_split: "1" }),
    ),
    { hidden: false, split: true, redirect: null },
  );
});

void test("a link keeps what it says and says the choices, or neither for the plain view", () => {
  assert.equal(
    withView("/a/b/compare/x...y?file=src%2Fa.ts#files-h", {
      hidden: true,
      split: true,
    }),
    "/a/b/compare/x...y?file=src%2Fa.ts&w=1&diff=split#files-h",
  );
  assert.equal(
    withView("/a/b/compare/x...y?w=1&diff=split&file=a#files-h", {
      hidden: false,
      split: false,
    }),
    "/a/b/compare/x...y?file=a#files-h",
  );
  assert.equal(
    withView("/a/b/pull/3/files", { hidden: false, split: false }),
    "/a/b/pull/3/files",
  );
});

void test("the switches go back only to a path on this site", () => {
  assert.equal(
    chosenBack("/a/b/commit/c?w=1", { hidden: false, split: true }),
    "/a/b/commit/c?diff=split",
  );
  for (const away of [
    "https://elsewhere.test/",
    "//elsewhere.test/x",
    "/\\elsewhere.test",
    "",
    null,
  ])
    assert.equal(chosenBack(away, { hidden: false, split: false }), "/");
});
