// The TypeScript-only check (scripts/sources.ts): which files it refuses, and the scan over a
// scratch repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSources,
  sourceRefusal,
  textRefusals,
} from "../../scripts/sources.ts";

// The refused texts, joined here so this file doesn't say them itself.
const CAST = ["as", "unknown", "as"].join(" ");
const LINT = ["eslint", "disable-next-line"].join("-");
const OX = ["oxlint", "disable"].join("-");
const TS = (d: string) => `@${"ts"}-${d}`;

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

void test("refuses a double cast through unknown, and every lint and compiler directive, wherever the line has it", () => {
  const lines = [
    `const a = b ${CAST} C;`,
    `// ${LINT} no-undef`,
    `/* ${OX} */`,
    `// ${TS("ignore")}`,
    `// ${TS("expect-error")} why`,
    `// ${TS("nocheck")}`,
  ];
  assert.deepEqual(textRefusals(lines.join("\n")), [
    "1: a double cast through unknown: narrow the value, or change the type",
    "2: a lint directive: fix what the rule names, or take the rule up with the program",
    "3: a lint directive: fix what the rule names, or take the rule up with the program",
    "4: a compiler directive: fix the type error",
    "5: a compiler directive: fix the type error",
    "6: a compiler directive: fix the type error",
  ]);
  // A cast wrapped across lines, as a formatter may leave it, is found at the line it starts on.
  assert.deepEqual(
    textRefusals(
      ["const a = (", `  b ${CAST.replace(/ as$/, "")}`, "  as C", ");"].join(
        "\n",
      ),
    ),
    ["2: a double cast through unknown: narrow the value, or change the type"],
  );
  // What is allowed: a single cast to unknown, a cast from it, and words that only look alike.
  assert.deepEqual(
    textRefusals(
      [
        "const u = x as unknown;",
        "const t = u as T;",
        "// has unknown assets",
        "const tsIgnored = 1;",
      ].join("\n"),
    ),
    [],
  );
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
    // Code files are read; other files (docs) may name the texts, as this program's notes do.
    writeFileSync(join(dir, "scripts/cast.ts"), `\nconst a = b ${CAST} C;\n`);
    writeFileSync(
      join(dir, "scripts/page.astro"),
      `---\n// ${TS("nocheck")}\n---\n`,
    );
    writeFileSync(join(dir, "notes.md"), `Never ${CAST} or ${LINT}.\n`);
    git("add", ".");
    assert.deepEqual(checkSources(dir).sort(), [
      "scripts/cast.ts:2: a double cast through unknown: narrow the value, or change the type",
      "scripts/kind.mts: a .mts or .cts: plain .ts only",
      "scripts/new.js: JavaScript: write it in TypeScript (.ts)",
      "scripts/old.mjs: JavaScript: write it in TypeScript (.ts)",
      "scripts/page.astro:2: a compiler directive: fix the type error",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
