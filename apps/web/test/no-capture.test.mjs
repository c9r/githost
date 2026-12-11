// No screenshots in the web suites: tests/web (axe in the platform's Chrome) and these unit tests
// read styles and the DOM only. A capture keeps the owner's display awake, so screenshots live in
// one place, the UI gate (tests/ui, which counts them), and in scripts/ui-shots.mjs for review.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
// Spelled in pieces, so this file doesn't match itself.
const CAPTURE = new RegExp(["screen", "shot\\s*\\(", "|", "Page\\.capture", "Screenshot", "|", "startScreen", "cast"].join(""));
const files = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  if (n === "node_modules") return [];
  return statSync(p).isDirectory() ? files(p) : /\.(mjs|js|ts|tsx)$/.test(n) ? [p] : [];
});

test("tests/web and apps/web/test take no screenshots", () => {
  const hits = [join(root, "tests/web"), join(root, "apps/web/test")].flatMap(files)
    .filter((f) => CAPTURE.test(readFileSync(f, "utf8")))
    .map((f) => relative(root, f));
  assert.deepEqual(hits, [], `screenshots in ${hits.join(", ")}: shoot in tests/ui (counted) or scripts/ui-shots.mjs, not here`);
});
