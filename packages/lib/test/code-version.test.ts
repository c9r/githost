// What's deployed (code-version.ts): the version's tag, or the deploy's GITHOST_COMMIT when a secret's
// change made a version without one. Every reader goes through it, so they agree.
import assert from "node:assert/strict";
import { test } from "node:test";
import { codeVersionOf } from "../src/code-version.ts";

void test("the tag, when the version has one, whatever GITHOST_COMMIT says", () => {
  assert.deepEqual(
    codeVersionOf({ id: "v1", tag: "0123456789ab" }, undefined),
    {
      tag: "0123456789ab",
      id: "v1",
    },
  );
  assert.deepEqual(
    codeVersionOf({ id: "v1", tag: "0123456789ab" }, "fedcba987654"),
    { tag: "0123456789ab", id: "v1" },
  );
});

void test("GITHOST_COMMIT, when a secret's change left the version untagged", () => {
  assert.deepEqual(codeVersionOf({ id: "v2", tag: "" }, " fedcba987654\n"), {
    tag: "fedcba987654",
    id: "v2",
  });
  assert.deepEqual(codeVersionOf(undefined, "fedcba987654"), {
    tag: "fedcba987654",
    id: null,
  });
});

void test("null where there's neither, as before", () => {
  assert.deepEqual(codeVersionOf(undefined, undefined), {
    tag: null,
    id: null,
  });
  assert.deepEqual(codeVersionOf({ id: "", tag: "" }, ""), {
    tag: null,
    id: null,
  });
  assert.deepEqual(codeVersionOf({ id: "v3", tag: "" }, "  "), {
    tag: null,
    id: "v3",
  });
});
