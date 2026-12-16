// GitHub's `/blob/<ref>/<path>` and `/tree/<ref>/<path>`, divided into the ref and the path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { plainSplit, splitAt } from "../src/lib/ref-split.ts";

const SHA = "a1".repeat(20);

void test("a whole commit or HEAD needs no look at the refs; anything else does", () => {
  assert.deepEqual(plainSplit(SHA + "/src/a.ts"), {
    ref: SHA,
    path: "src/a.ts",
  });
  assert.deepEqual(plainSplit(SHA), { ref: SHA, path: "" });
  assert.deepEqual(plainSplit("HEAD/a.ts"), { ref: "", path: "a.ts" });
  assert.equal(plainSplit("main/a.ts"), null);
  assert.equal(plainSplit("a1a1a1a/a.ts"), null);
});

void test("the ref that's there says where the path starts, a branch before a tag", () => {
  assert.deepEqual(
    splitAt("docs/folding/src/a.ts", [
      "refs/heads/docs/folding",
      "refs/tags/docs",
    ]),
    { ref: "refs/heads/docs/folding", path: "src/a.ts" },
  );
  assert.deepEqual(splitAt("v1/a.ts", ["refs/tags/v1"]), {
    ref: "refs/tags/v1",
    path: "a.ts",
  });
  assert.deepEqual(splitAt("docs/folding", ["refs/heads/docs/folding"]), {
    ref: "refs/heads/docs/folding",
    path: "",
  });
  assert.deepEqual(splitAt("refs/heads/main/a.ts", ["refs/heads/main"]), {
    ref: "refs/heads/main",
    path: "a.ts",
  });
});

void test("with no such ref, the first segment is it: an abbreviated commit, or one the page says isn't there", () => {
  assert.deepEqual(splitAt("a1a1a1a/src/a.ts", []), {
    ref: "a1a1a1a",
    path: "src/a.ts",
  });
  assert.deepEqual(splitAt("gone", []), { ref: "gone", path: "" });
});
