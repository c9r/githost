// The TypeScript-only check (scripts/sources.ts): which files it refuses, that its list of files
// still being converted holds only JavaScript with a step, and the scan over a scratch repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWED, checkSources, sourceRefusal } from "../../scripts/sources.ts";

void test("refuses JavaScript and module-kind TypeScript; lets .ts, .tsx and node_modules through", () => {
  const none = new Map<string, string>();
  for (const p of [
    "a.js",
    "scripts/x.mjs",
    "x.cjs",
    "c.jsx",
    "tests/y.mts",
    "z.cts",
  ])
    assert.ok(sourceRefusal(p, none), p);
  for (const p of [
    "a.ts",
    "apps/web/src/c.tsx",
    "x.d.ts",
    "node_modules/a/index.js",
    "apps/web/node_modules/b.mjs",
    "notes.md",
    "a.json",
  ])
    assert.equal(sourceRefusal(p, none), null, p);
  assert.equal(
    sourceRefusal("a.mjs", new Map([["a.mjs", "converting in step 3"]])),
    null,
  );
  assert.match(
    sourceRefusal("a.mts", new Map([["a.mts", "converting in step 3"]])) ?? "",
    /plain \.ts/,
  );
});

void test("every file still being converted is JavaScript, and names the step that converts it", () => {
  for (const [p, why] of ALLOWED) {
    assert.match(p, /\.(?:js|mjs|cjs|jsx)$/, p);
    assert.match(why, /^converting in step \d\b/, `${p}: ${why}`);
  }
});

void test("the scan: tracked files by path, and list entries already converted", () => {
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
    const allowed = new Map([
      ["scripts/old.mjs", "converting in step 3"],
      ["scripts/done.mjs", "converting in step 1"],
    ]);
    assert.deepEqual(checkSources(dir, allowed).sort(), [
      "scripts/done.mjs: converted, so off scripts/sources.ts's ALLOWED",
      "scripts/kind.mts: a .mts or .cts: plain .ts only",
      "scripts/new.js: JavaScript: write it in TypeScript (.ts)",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
