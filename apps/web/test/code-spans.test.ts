import assert from "node:assert/strict";
import { test } from "node:test";
import { codeSpans } from "../src/lib/code-spans.ts";

const shown = (t: string) =>
  codeSpans(t)
    .map((p) => (p.code ? `<${p.text}>` : p.text))
    .join("");

void test("a title's backticks become code; the rest stays as written", () => {
  assert.equal(
    shown("The program's config still lists `projects: [projects/]`"),
    "The program's config still lists <projects: [projects/]>",
  );
  assert.equal(shown("`a` and `b`"), "<a> and <b>");
  assert.equal(shown("No code here"), "No code here");
});

void test("CommonMark's rule: runs of the same length, one space trimmed from both ends", () => {
  assert.equal(shown("``a ` b``"), "<a ` b>");
  assert.equal(shown("`` `x` ``"), "<`x`>");
  assert.equal(shown("`  `"), "<  >");
  // A run closed only by a longer run isn't closed.
  assert.equal(shown("`a``"), "`a``");
});

void test("an unclosed backtick is text", () => {
  assert.equal(shown("it's 5` long"), "it's 5` long");
  assert.deepEqual(codeSpans("`"), [{ code: false, text: "`" }]);
});
