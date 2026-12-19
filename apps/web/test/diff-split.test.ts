// A patch side by side (lib/diff.ts splitRows, githost/githost#294): what stands beside what.
import assert from "node:assert/strict";
import test from "node:test";
import { parsePatch, splitRows, type SplitRow } from "../src/lib/diff.ts";

/** Each row as text: "old | new" by line numbers, "-" for nothing, or the hunk's header. */
function said(patch: string): string[] {
  const lines = parsePatch(patch);
  const n = (i: number | null, side: "old" | "new") => {
    if (i === null) return "-";
    const l = lines[i];
    return l === undefined || l.t === "hunk" || l.t === "meta"
      ? "?"
      : String(l[side]);
  };
  return splitRows(lines).map((r: SplitRow) =>
    r.t === "pair" ? `${n(r.left, "old")} | ${n(r.right, "new")}` : r.t,
  );
}

void test("an unchanged line stands on both sides; removals stand beside the additions after them", () => {
  assert.deepEqual(said("@@ -1,4 +1,4 @@\n a\n-b\n-c\n+B\n+C\n d\n"), [
    "hunk",
    "1 | 1",
    "2 | 2",
    "3 | 3",
    "4 | 4",
  ]);
});

void test("the longer run's rest stands beside nothing", () => {
  assert.deepEqual(said("@@ -1,3 +1,2 @@\n a\n-b\n-c\n+B\n"), [
    "hunk",
    "1 | 1",
    "2 | 2",
    "3 | -",
  ]);
  assert.deepEqual(said("@@ -1,1 +1,3 @@\n a\n+b\n+c\n"), [
    "hunk",
    "1 | 1",
    "- | 2",
    "- | 3",
  ]);
});

void test("a removal after additions starts its own run, and each hunk and note keeps its place", () => {
  assert.deepEqual(
    said(
      "@@ -1,2 +1,2 @@\n+x\n-a\n b\n@@ -9 +9 @@\n-y\n+z\n\\ No newline at end of file\n",
    ),
    ["hunk", "- | 1", "1 | -", "2 | 2", "hunk", "9 | 9", "meta"],
  );
});
