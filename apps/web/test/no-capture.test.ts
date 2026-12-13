// No screenshots in the web suites: tests/web (axe in the platform's Chrome) and these unit tests
// read styles and the DOM only. A screenshot keeps the owner's display awake, so captures live in
// tests/ui, as screencast frames (no display-sleep assertion), counted: tests/ui/capture.ts, one frame
// per view, which scripts/ui-shots.ts uses, and tests/ui/shoot.ts, the UI gate's.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
// Spelled in pieces, so this file doesn't match itself.
const CAPTURE = new RegExp(
  [
    "screen",
    "shot\\s*\\(",
    "|",
    "Page\\.capture",
    "Screenshot",
    "|",
    "startScreen",
    "cast",
  ].join(""),
);
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === "node_modules") return [];
    return statSync(p).isDirectory()
      ? files(p)
      : /\.(mjs|js|ts|tsx)$/.test(n)
        ? [p]
        : [];
  });

void test("tests/web, apps/web/test and scripts take no screenshots", () => {
  const hits = [
    join(root, "tests/web"),
    join(root, "apps/web/test"),
    join(root, "scripts"),
  ]
    .flatMap(files)
    .filter((f) => CAPTURE.test(readFileSync(f, "utf8")))
    .map((f) => relative(root, f));
  assert.deepEqual(
    hits,
    [],
    `screenshots in ${hits.join(", ")}: use capture() from tests/ui/capture.ts (one screencast frame, counted)`,
  );
});
