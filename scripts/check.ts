#!/usr/bin/env node
// Check what a change touches, and no more: what a landing and a pull request run. A couple of minutes.
//
//   node scripts/check.ts [--list] [--no-tests | --types]      against $GATE_BASE, else origin/main
//
// The source scans, the format and lint of its files, the types of the packages it touches and of those that import what it changed,
// and the tests that bear on it (scripts/bearing.ts). A change to styles, words or docs runs only the docs' own suites. Three kinds
// of change bring a guard of their own, since a miss reaches stored data or stops everyone's build:
// - apps/repo's code or migrations: every Domain's alarm budget, that an export accounts for
//   every table, and that no aspect leaves the migrations;
// - any migration: packages/rest's suite, which runs its queries on the directory's real schema;
// - crates/: clippy over the workspace, and the touched crates' own tests.
// What the config decides (config/check.ts) runs when config changed, or when a changed file imports the directory's
// modules, whose one-writer rule it holds (a read of directory/d1 from packages/rest reached main past every check).
//
// What it can't see: a test that reaches a changed route over HTTP and doesn't import it, and the suites that
// serve githost. Every suite runs on main (`gate.ts --all`), which finds those; a red there is fixed on main.
// --list says what would run. --no-tests leaves the tests to whoever asks (they chose their own), but not the
// guards. --types checks the types and nothing else: what a merge of main into a checked change can break.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bearing, importersOf } from "./bearing.ts";
import { changedFiles } from "./changed.ts";

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const unknown = args.filter(
  (a) => !["--list", "--no-tests", "--types"].includes(a),
);
if (unknown.length > 0) {
  console.error(`check: no such option: ${unknown.join(" ")}`);
  process.exit(2);
}
const base = process.env.GATE_BASE ?? "origin/main";
const changed = changedFiles(root, base);
if (changed === undefined) {
  console.error(
    `check: git can't say what changed since ${base}: fetch it, or set GATE_BASE`,
  );
  process.exit(2);
}
// A change that seems to touch hundreds of files is usually a base that's hours behind main (an origin/main
// nobody fetched), and checking it runs nearly every suite on this machine: say so instead.
const MANY = 300;
if (
  changed.length > MANY &&
  process.env.GATE_BASE === undefined &&
  process.env.GATE_FILES === undefined &&
  !args.includes("--list")
) {
  console.error(
    `check: ${String(changed.length)} files changed since ${base}, which is probably behind main. ` +
      "Fetch main and set GATE_BASE to it (land.ts does), or run it on GitHub with away.ts.",
  );
  process.exit(2);
}
// What's deleted has nothing left to check, but what imported it does: the types say so.
const files = changed.filter((f) => existsSync(join(root, f)));

interface Step {
  name: string;
  cmd: readonly [string, ...string[]];
}
const steps: Step[] = [];
const step = (name: string, ...cmd: [string, ...string[]]): void =>
  void steps.push({ name, cmd });

const packageOf = (f: string): string | undefined =>
  /^(?:apps|packages)\/[^/]+(?=\/)/.exec(f)?.[0];
const ts = files.filter((f) => /\.tsx?$/.test(f));
const code = files.filter((f) => /\.(?:tsx?|astro)$/.test(f));
/** What decides everyone's types: a dependency's version, or the settings every package extends. */
const everyones = changed.some((f) =>
  [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "tsconfig.base.json",
  ].includes(f),
);

// First, and whatever changed: what stops everyone's landing if it reaches main (scripts/paths.ts, sources.ts).
step("scans", "node", "scripts/gate.ts", "--preflight");
if (ts.length > 0) step("format", "pnpm", "exec", "oxfmt", "--check", ...ts);
if (code.length > 0 || everyones)
  step("astro-types", "node", "scripts/astro-types.ts");
if (changed.includes(".oxlintrc.json") || everyones)
  step("lint", "pnpm", "exec", "oxlint");
else if (code.length > 0) step("lint", "pnpm", "exec", "oxlint", ...code);

if (everyones) step("types", "pnpm", "typecheck");
else {
  const typed = new Set([
    ...code,
    ...changed.filter((f) => /(?:^|\/)(?:package|tsconfig)\.json$/.test(f)),
    ...importersOf(root, changed),
  ]);
  const packages = new Set(
    [...typed].map(packageOf).filter((p) => p !== undefined),
  );
  if ([...typed].some((f) => f.startsWith("tests/ui/")))
    step("types-ui", "pnpm", "exec", "tsc", "-p", "tests/ui");
  if (
    [...typed].some((f) => packageOf(f) === undefined || f === "tsconfig.json")
  )
    step("types-root", "pnpm", "exec", "tsc", "-p", ".");
  if (packages.size > 0)
    step(
      "types",
      "pnpm",
      ...[...packages].sort().flatMap((p) => ["--filter", `./${p}`]),
      "--if-present",
      "typecheck",
    );
  // Pages have a checker of their own, which takes minutes over all of them: the ones touched, and those that
  // import what changed. All of them when the checker itself changed.
  const pages = packages.has("apps/astro-check")
    ? []
    : [...typed].filter((f) => /^apps\/web\/.*\.astro$/.test(f));
  if (pages.length > 0)
    step(
      "types-pages",
      "node",
      "apps/astro-check/check.ts",
      ...pages.sort().map((f) => f.slice("apps/web/".length)),
    );
}

const tests = args.includes("--no-tests")
  ? { run: [], shared: [] }
  : bearing(root, files);
const chosen = new Set(tests.run);
const repo = changed.some((f) =>
  /^apps\/repo\/(?:src|migrations)\/.*\.(?:ts|sql)$/.test(f),
);
if (repo)
  for (const t of ["alarms", "export", "retired-aspects"])
    chosen.add(`apps/repo/test/${t}.test.ts`);
// The docs name routes, tools and shots that code serves, so either side can break them: a doc naming a route,
// or api dropping one the docs name (157f1d3365 did, and main went red past every check). The web's docs suite
// takes a few seconds, so it runs whatever changed; mcp's, which reads the tool list against the docs, runs when
// the docs change (bearing finds it for mcp's own changes).
chosen.add("apps/web/test/docs.test.ts");
if (changed.some((f) => f.startsWith("docs/")))
  chosen.add("apps/mcp/test/docs.test.ts");

/** Whether a package's test file runs in the Workers runtime (vitest), or under node --test. */
const inWorkerd = (dir: string, file: string): boolean => {
  const { scripts } = JSON.parse(
    readFileSync(join(root, dir, "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  const script = scripts?.test ?? "";
  if (!script.includes("vitest")) return false;
  return !script.includes("node --test") || file.startsWith("test/workerd/");
};
const byRunner = new Map<
  string,
  { dir: string; workerd: boolean; at: string[] }
>();
for (const t of [...chosen].sort()) {
  const dir = packageOf(t) ?? ".";
  const file = dir === "." ? t : t.slice(dir.length + 1);
  const workerd = dir !== "." && inWorkerd(dir, file);
  const key = `${dir}${workerd ? " workerd" : ""}`;
  const group = byRunner.get(key) ?? { dir, workerd, at: [] };
  group.at.push(file);
  byRunner.set(key, group);
}
// The wasm these packages' tests load, for these sources: copied when the bin cache has it.
if (
  [...byRunner.values()].some((g) => /^apps\/(?:repo|git|engine)$/.test(g.dir))
)
  step(
    "wasm",
    "node",
    "--input-type=module-typescript",
    "-e",
    'import { buildWasm } from "./scripts/build.ts"; await buildWasm();',
  );
for (const [name, { dir, workerd, at }] of byRunner)
  step(
    `tests ${name}`,
    "pnpm",
    ...(dir === "." ? [] : ["--filter", `./${dir}`]),
    "exec",
    ...(workerd ? ["vitest", "run"] : ["node", "--test"]),
    ...at,
  );
if (changed.some((f) => f.endsWith(".sql")))
  step(
    "rest on the real schema",
    "pnpm",
    "--filter",
    "./packages/rest",
    "test",
  );
/** Whether a changed file imports one of the directory's modules, by name or by path into the package. */
const readsDirectory = changed.some(
  (f) =>
    /\.(?:ts|tsx|astro)$/.test(f) &&
    existsSync(f) &&
    /@githost\/directory\/|packages\/directory\/src\//.test(
      readFileSync(f, "utf8"),
    ),
);
if (
  readsDirectory ||
  changed.some((f) =>
    /^(?:config\/|apps\/[^/]+\/(?:resources|cloudflare\.config|wrangler\.config)\.ts$)/.test(
      f,
    ),
  )
)
  step("config", "node", "--test", "config/check.ts");
if (
  changed.some((f) => /^(?:crates\/|Cargo\.|\.cargo\/|rust-toolchain)/.test(f))
) {
  step("cargo-fetch", "cargo", "fetch", "--locked");
  step(
    "clippy",
    "cargo",
    "clippy",
    "--workspace",
    "--all-targets",
    "--offline",
    "--",
    "-D",
    "warnings",
  );
  const crates = new Set(
    files.flatMap((f) => {
      const dir = /^crates\/[^/]+(?=\/)/.exec(f)?.[0];
      if (dir === undefined) return [];
      const name = /^name = "([^"]+)"/m.exec(
        readFileSync(join(root, dir, "Cargo.toml"), "utf8"),
      )?.[1];
      return name === undefined ? [] : [name];
    }),
  );
  if (crates.size > 0)
    step(
      "cargo",
      "cargo",
      "test",
      "--offline",
      ...[...crates].flatMap((c) => ["-p", c]),
    );
}

const wanted = args.includes("--types")
  ? steps.filter((s) => /^(?:astro-)?types/.test(s.name))
  : steps;
console.log(
  `check: ${String(changed.length)} changed file(s), ${String(chosen.size)} test file(s) bear on them`,
);
for (const { file, reached } of tests.shared)
  console.log(
    `check: ${file} is shared by ${String(reached)} test files: its types are checked, and main's full run has the rest`,
  );
if (args.includes("--list")) {
  for (const s of wanted) console.log(`${s.name}: ${s.cmd.join(" ")}`);
  process.exit(0);
}

// One at a time, each saying how long it took; a failure doesn't hide the next one's.
const failed: string[] = [];
let current: ReturnType<typeof spawn> | undefined;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.on(signal, () => {
    current?.kill(signal);
    process.exit(code);
  });
const began = performance.now();
for (const { name, cmd } of wanted) {
  const t = performance.now();
  console.log(`\n== ${name}`);
  const ok = await new Promise<boolean>((done) => {
    const [bin, ...rest] = cmd;
    current = spawn(bin, rest, {
      cwd: root,
      stdio: ["ignore", "inherit", "inherit"],
    });
    current.on("error", (e) => {
      console.error(e.message);
      done(false);
    });
    current.on("close", (c) => done(c === 0));
  });
  if (!ok) failed.push(name);
  console.log(
    `${ok ? "ok  " : "FAIL"} ${name} ${((performance.now() - t) / 1000).toFixed(0)} s`,
  );
}
console.log(
  `\ncheck: ${failed.length === 0 ? "passed" : `FAILED: ${failed.join(", ")}`} in ${((performance.now() - began) / 1000).toFixed(0)} s`,
);
process.exit(failed.length === 0 ? 0 : 1);
