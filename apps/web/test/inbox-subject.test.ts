// What the notifications page calls a thread's subject: a record file with no number is a decision,
// and one with a number is an issue file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decisionPathOf } from "../src/lib/inbox/subject.ts";

void test("a record file with no number is a decision, by its path", () => {
  assert.equal(
    decisionPathOf({
      type: "File",
      url: "https://githost.test/repos/3/record/file?path=decisions%2Fpausing-a-check.md",
    }),
    "decisions/pausing-a-check.md",
  );
});

void test("an issue file, an issue and a file with no path are not decisions", () => {
  assert.equal(
    decisionPathOf({
      type: "File",
      url: "https://githost.test/repos/3/issues/7",
    }),
    null,
  );
  assert.equal(
    decisionPathOf({
      type: "Issue",
      url: "https://githost.test/repos/3/issues/8",
    }),
    null,
  );
  assert.equal(
    decisionPathOf({
      type: "File",
      url: "https://githost.test/repos/3/record/file",
    }),
    null,
  );
  assert.equal(decisionPathOf({ type: "File", url: null }), null);
});
