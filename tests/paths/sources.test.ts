// The TypeScript-only check (scripts/sources.ts): which files it refuses, and the scan over a
// scratch repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSources, sourceRefusal } from "../../scripts/sources.ts";

void test("refuses JavaScript and module-kind TypeScript; lets .ts, .tsx and node_modules through", () => {
  for (const p of ["a.js", "scripts/x.mjs", "x.cjs", "c.jsx"])
    assert.match(sourceRefusal(p) ?? "", /write it in TypeScript/, p);
  for (const p of ["tests/y.mts", "z.cts"])
    assert.match(sourceRefusal(p) ?? "", /plain \.ts/, p);
  for (const p of [
    "a.ts",
    "apps/web/src/c.tsx",
    "x.d.ts",
    "node_modules/a/index.js",
    "apps/web/node_modules/b.mjs",
    "notes.md",
    "a.json",
  ])
    assert.equal(sourceRefusal(p), null, p);
});

void test("the scan: every tracked file, by path", () => {
  const dir = mkdtempSync(join(tmpdir(), "sources-"));
  const git = (...a: string[]): string =>
    execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q");
    mkdirSync(join(dir, "scripts"));
    for (const f of [
      "scripts/ok.ts",
      "scripts/old.mjs",
      "scripts/new.js",
      "scripts/kind.mts",
    ])
      writeFileSync(join(dir, f), "\n");
    git("add", ".");
    assert.deepEqual(checkSources(dir).sort(), [
      "scripts/kind.mts: a .mts or .cts: plain .ts only",
      "scripts/new.js: JavaScript: write it in TypeScript (.ts)",
      "scripts/old.mjs: JavaScript: write it in TypeScript (.ts)",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
