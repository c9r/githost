#!/usr/bin/env node
// The unit tests a change can affect, by file: what a push to main runs (.github/workflows/gate.yml).
//
//   node scripts/affected.ts [--list]
//
// A test file is affected when a file changed since $GATE_BASE is one it imports, however far, across
// packages too. Type-only imports don't count: the type check covers them. What a test reaches without
// importing it (its Worker's own entry, a file it reads by path) isn't seen here; the nightly run of
// every suite covers that. --list prints the files and runs nothing. Node built-ins only.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "./env.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a: string[]): string[] =>
  execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\n")
    .filter(Boolean);

const files = new Set(
  git("ls-files", "apps", "packages", "config", "scripts", "tests"),
);

/** Each workspace package's name, where it is, and what its exports name. */
const packages = [...files]
  .filter((f) => /^(?:apps|packages)\/[^/]+\/package\.json$/.test(f))
  .map((f) => {
    const json = JSON.parse(readFileSync(join(root, f), "utf8")) as {
      name: string;
      exports?: Record<string, string>;
    };
    return { dir: dirname(f), name: json.name, exports: json.exports ?? {} };
  });

/** The file an import in `from` names, or undefined for one outside the workspace. */
function resolve(from: string, spec: string): string | undefined {
  const path = spec.replace(/\?.*$/, "");
  if (path.startsWith(".")) {
    const at = normalize(join(dirname(from), path));
    return [at, `${at}.ts`, `${at}/index.ts`].find((p) => files.has(p));
  }
  const pkg = packages.find(
    (p) => path === p.name || path.startsWith(`${p.name}/`),
  );
  const to = pkg?.exports[`.${path.slice(pkg.name.length)}`];
  return pkg === undefined || typeof to !== "string"
    ? undefined
    : normalize(join(pkg.dir, to));
}

const IMPORT =
  /(?:^|[\s;}])(?:import|export)\s+(?!type\b)(?:[^"'`;]*?\sfrom\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']|new URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url/g;

const importers = new Map<string, string[]>();
for (const file of files) {
  if (!/\.(?:[cm]?[jt]sx?|astro)$/.test(file) || !existsSync(join(root, file)))
    continue;
  for (const m of readFileSync(join(root, file), "utf8").matchAll(IMPORT)) {
    const to = resolve(file, m[1] ?? m[2] ?? m[3] ?? "");
    if (to !== undefined)
      importers.set(to, [...(importers.get(to) ?? []), file]);
  }
}

const TEST = /^((?:apps|packages)\/[^/]+)\/(test\/.*\.test\.[cm]?tsx?)$/;

/** The tests that import any of `changed`, however far. */
export function affected(changed: readonly string[]): string[] {
  // A Set's iteration reaches what is added to it on the way, so this follows every importer.
  const seen = new Set(changed);
  for (const f of seen) for (const i of importers.get(f) ?? []) seen.add(i);
  return [...seen]
    .filter((f) => TEST.test(f) && existsSync(join(root, f)))
    .sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tests = affected(
    git("diff", "--name-only", `${env("GATE_BASE") ?? "origin/main"}...HEAD`),
  );
  console.log(`${String(tests.length)} test files affected`);
  for (const t of tests) console.log(`  ${t}`);
  if (process.argv.includes("--list")) process.exit(0);
  const runs = new Map<string, string[]>();
  for (const t of tests) {
    const [, dir = "", file = ""] = TEST.exec(t) ?? [];
    // A test of the Workers runtime runs under its package's vitest; the rest are node's own.
    const vitest = /from "vitest"/.test(readFileSync(join(root, t), "utf8"));
    const key = `${dir} ${vitest ? "vitest" : "node"}`;
    runs.set(key, [...(runs.get(key) ?? []), file]);
  }
  let failed = false;
  for (const [key, list] of runs) {
    const [dir = "", runner] = key.split(" ");
    const cmd =
      runner === "vitest"
        ? ["pnpm", "exec", "vitest", "run", ...list]
        : ["node", "--test", "--test-reporter=spec", ...list];
    const { status } = spawnSync(cmd[0] ?? "", cmd.slice(1), {
      cwd: join(root, dir),
      stdio: "inherit",
    });
    failed ||= status !== 0;
  }
  process.exit(failed ? 1 : 0);
}
