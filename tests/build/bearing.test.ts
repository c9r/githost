// scripts/bearing.ts: the tests that bear on a change, on a small tree made here and on this one.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { bearing, importersOf, SHARED } from "../../scripts/bearing.ts";

/** A checkout holding `files`, by path. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "bearing-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const root = tree({
  "packages/lib/package.json": `{"name":"@x/lib","exports":{"./*":"./src/*.ts"}}`,
  "packages/lib/src/time.ts": "export const now = 1;",
  "apps/a/package.json": `{"name":"@x/a"}`,
  "apps/a/src/index.ts": `import "./merge/merge-ops.ts"; import "./merge/merge-sql.ts"; import "./word.ts";`,
  "apps/a/src/merge/merge-ops.ts": `import { now } from "@x/lib/time"; import "./merge-sql.ts"; export { now };`,
  "apps/a/src/merge/merge-sql.ts": `import "./0001.sql";`,
  "apps/a/src/merge/0001.sql": "",
  "apps/a/src/word.ts": "",
  "apps/a/test/ops.test.ts": `import "../src/merge/merge-ops.ts";`,
  "apps/a/test/merge-http.test.ts": `import "./world.ts";`,
  "apps/a/test/world.ts": `import "../src/index.ts";`,
  ...Object.fromEntries(
    Array.from({ length: SHARED }, (_, i) => [
      `apps/a/test/w${String(i)}.test.ts`,
      `import "./world.ts";`,
    ]),
  ),
});
const ran = (...files: string[]): string[] => bearing(root, files).run;

void test("a file runs the tests nearest by imports, and those named for its part", () => {
  assert.deepEqual(ran("apps/a/src/merge/merge-sql.ts"), [
    "apps/a/test/merge-http.test.ts",
    "apps/a/test/ops.test.ts",
  ]);
  // Across packages, and through a migration's import.
  assert.deepEqual(ran("packages/lib/src/time.ts"), [
    "apps/a/test/ops.test.ts",
  ]);
  assert.ok(
    ran("apps/a/src/merge/0001.sql").includes("apps/a/test/ops.test.ts"),
  );
});

void test("a test file runs itself; styles, words and a deleted file run none", () => {
  assert.deepEqual(ran("apps/a/test/w1.test.ts"), ["apps/a/test/w1.test.ts"]);
  assert.deepEqual(
    ran("apps/a/src/a.css", "README.md", "apps/a/src/gone.ts"),
    [],
  );
});

void test("a type-only import runs no test, and its types are still checked", () => {
  const typed = tree({
    "apps/a/package.json": `{"name":"@x/a"}`,
    "packages/lib/package.json": `{"name":"@x/lib"}`,
    "apps/a/src/shape.ts": "export interface Shape { n: number }",
    "apps/a/test/user.test.ts": `import type { Shape } from "../src/shape.ts";`,
  });
  assert.deepEqual(bearing(typed, ["apps/a/src/shape.ts"]).run, []);
  assert.deepEqual(importersOf(typed, ["apps/a/src/shape.ts"]), [
    "apps/a/test/user.test.ts",
  ]);
});

void test("a file too many tests are near to runs none of them, and is named", () => {
  const { run, shared } = bearing(root, ["apps/a/src/word.ts"]);
  assert.deepEqual(run, []);
  assert.deepEqual(shared, [
    { file: "apps/a/src/word.ts", reached: SHARED + 1 },
  ]);
});

void test("the files that import a changed one are those whose types it can break, a deleted one's too", () => {
  assert.deepEqual(importersOf(root, ["packages/lib/src/time.ts"]), [
    "apps/a/src/merge/merge-ops.ts",
  ]);
  const lost = tree({
    "apps/a/package.json": `{"name":"@x/a"}`,
    "packages/lib/package.json": `{"name":"@x/lib"}`,
    "apps/a/src/b.ts": `import "./gone.ts";`,
  });
  assert.deepEqual(importersOf(lost, ["apps/a/src/gone.ts"]), [
    "apps/a/src/b.ts",
  ]);
});

void test("here: an aspect's query file runs that aspect's tests, not its Worker's whole suite", () => {
  const { run } = bearing(join(import.meta.dirname, "../.."), [
    "apps/repo/src/protection/protection-sql.ts",
  ]);
  assert.ok(run.includes("apps/repo/test/protection.test.ts"));
  assert.ok(run.length <= 2 * SHARED, run.join(" "));
});
