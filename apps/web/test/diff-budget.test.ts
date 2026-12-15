// Files changed's inline budget (lib/diff-budget.ts): a file past DIFF_LINES_FILE is held as large,
// files past the page's DIFF_LINES_PAGE are held as over the page, a held file keeps no patch or
// tokens, and the file the viewer asked to load is drawn whatever its size, spending nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DIFF_LINES_FILE,
  DIFF_LINES_PAGE,
  budgeted,
} from "../src/lib/diff-budget.ts";
import type { PullFile } from "../src/lib/collab.ts";

const file = (filename: string, lines: number): PullFile => ({
  filename,
  status: "modified",
  additions: lines,
  deletions: 0,
  changes: lines,
  patch: Array.from({ length: lines }, (_, i) => `+line ${i}`).join("\n"),
  hl: Array.from({ length: lines }, () => null),
});

void test("a file past the per-file budget is held as large, without its patch or tokens", () => {
  const [big, small] = budgeted(
    [file("big.ts", DIFF_LINES_FILE + 1), file("small.ts", 10)],
    undefined,
  );
  assert.equal(big?.held, "large");
  assert.equal(big?.patch, undefined);
  assert.equal(big?.hl, undefined);
  assert.equal(small?.held, undefined);
  assert.notEqual(small?.patch, undefined);
});

void test("files past the page's budget are held, and a later small one still fits if it can", () => {
  const per = DIFF_LINES_FILE;
  const count = Math.floor(DIFF_LINES_PAGE / per);
  const files = [
    ...Array.from({ length: count }, (_, i) => file(`f${i}.ts`, per)),
    file("over.ts", 1),
  ];
  const out = budgeted(files, undefined);
  assert.equal(out.filter((f) => f.held === undefined).length, count);
  assert.equal(out.at(-1)?.held, "page");
});

void test("the file asked for is drawn whatever its size, and spends nothing", () => {
  const out = budgeted(
    [file("big.ts", DIFF_LINES_FILE * 2), file("next.ts", DIFF_LINES_FILE)],
    "big.ts",
  );
  assert.equal(out[0]?.held, undefined);
  assert.equal(out[1]?.held, undefined);
});

void test("a file with no patch (binary, or too large to diff) is left as it is", () => {
  const { patch: _patch, ...binary } = file("logo.png", 0);
  const [out] = budgeted([binary], undefined);
  assert.equal(out?.held, undefined);
  assert.equal(out?.patch, undefined);
});
