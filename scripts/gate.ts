#!/usr/bin/env node
// `pnpm gate:quick`: the quick gate, its independent suites in parallel, sharing one build.
//
//   node scripts/gate.ts [--all | --only a,b] [--short] [--cargo-jobs N] [--list | --preflight]
//
// By default it runs only the suites the change can make fail, judged from the files it touches
// against its base (scripts/gate-reach.ts); the rest pass as skipped, saying so. tsc, fmt, lint
// and the preflight scans run for every change. --all runs every suite whatever changed (the
// nightly run); --only runs the suites it names. --short leaves out the suites that serve githost
// and cargo's, however far the change reaches: what a push to main runs. --preflight runs the preflight scans alone and stops:
// what land.ts runs on every landing, so the two can't drift apart. --plan prints what it would run
// as one command per machine, for running elsewhere (the program's away.ts --gate).
//
// 1. Build once (scripts/build.ts, under the checkout's build lock): native engine and runner,
//    wire.wasm, the web UI.
// 2. Copy the engine, the runner and every Worker's Build Output into the run's own bin/
//    (scripts/prebuild.ts) and run every suite at once, each in its own process group with its own
//    TMPDIR (so its own serve state dirs and scratch) and no PORT (so each runner picks a free
//    port, tests/port.ts). The serves those suites start get GITHOST_PREBUILT=<run>/bin and build
//    nothing (scripts/serve-system.ts, and scripts/serve.ts while a suite still starts it): they
//    don't queue on the build lock, and nothing rebuilds the Build Output they read.
//    test:serve (tests/serve/run.ts, when the checkout has it) deletes the engine binary in the
//    target dir and builds it again through serve: it alone runs without GITHOST_PREBUILT, which
//    is why the other serves run from copies.
// 3. Print a summary: each suite's pass/fail, duration and log; exit 0 iff every suite passed.
//
// GATE_JOBS=<n> (opt-in): at most n suites run at a time; unset, all at once. GITHOST_BIN_CACHE
// (scripts/bin-cache.ts) applies to the build, but not to test:serve, whose cold check needs cargo.
//
// The run directory (logs) is $TMPDIR/githost-gate-<random>; each suite's TMPDIR inside it is
// removed when the suite ends, its log is kept. A gate that's stopped removes its scratch too (the
// prebuilt binaries and every running suite's TMPDIR, gigabytes between them) on its way out, and
// keeps only the logs, which are what a stopped or failed gate is read from. One that's SIGKILLed
// can't, so each gate starts by removing run directories over a day old. Node built-ins only.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, stopBuilds, targetDir } from "./build.ts";
import { checkPaths } from "./paths.ts";
import { checkSources } from "./sources.ts";
import { env } from "./env.ts";
import { EVERY, reached, unitReach, workspace } from "./gate-reach.ts";
import { takeTurn, type Turn } from "./turns.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
// test:api in two shards, each on its own host: tests/api/run.ts --shard API_FIRST, and
// --skip API_FIRST (every other part of its PARTS, including any added later). search waits
// ~90 s on its queue whatever the load and needs accounts (run.ts's NEEDS); the rest is CPU-bound.
// Two hosts, not more: with four, every CPU-bound part slowed 3-7x and test:api took longer than
// whole (projects/code/notebooks/gate-speed.md on the program repository). `--no-api-shards` runs
// test:api whole instead.
// limits (tests/api/limits.ts) and plans (tests/api/plans.ts) serve their own hosts; they run while search's queue wait leaves the CPU idle.
const API_FIRST = "accounts,search,limits,plans";

/** A suite: its command, and when and how it runs. */
interface Suite {
  name: string;
  cmd: [string, ...string[]];
  /** Its shard group (`--only api` runs them all). */
  group?: string | undefined;
  /** false: starts beside the build, needing none of it. */
  build?: boolean | undefined;
  /** Runs against the built binaries and web UI (GITHOST_PREBUILT). */
  prebuilt?: boolean | undefined;
  env?: (() => Record<string, string | undefined>) | undefined;
  /** Why it has nothing to check (it passes as skipped), or undefined. */
  skip?: (() => string | undefined) | undefined;
  /** Whether this checkout has it. */
  when?: (() => boolean) | undefined;
  /** The suite it starts after. */
  after?: string | undefined;
  /** true: so light it runs without a turn on the machine (scripts/turns.ts). */
  light?: boolean | undefined;
}

/** A suite's outcome, as the summary prints it. */
interface Result {
  name: string;
  ok: boolean;
  secs: string;
  log: string;
  why?: string;
}

const apiSuites: Suite[] = process.argv.includes("--no-api-shards")
  ? [
      {
        name: "api",
        group: "api",
        cmd: [node, "tests/api/run.ts", "--serve"],
        prebuilt: true,
      },
    ]
  : ["--shard", "--skip"].map((flag, i) => ({
      name: `api/${i + 1}`,
      group: "api",
      cmd: [node, "tests/api/run.ts", "--serve", flag, API_FIRST],
      prebuilt: true,
    }));
/**
 * unit, split for CI jobs that each run one part beside the others (`--only unit/1`, … `--only unit/6`), each on a
 * machine of its own, after one shared build. Run on one machine, the parts would only contend: `unit` stays the
 * default here, and the parts run only when named. The split is by measured time (plat-d1, 2026-12-17, 4 CPUs, each
 * package alone):
 * - apps/repo, 843 s: three parts, by vitest's own --shard;
 * - apps/auth, 602 s: two parts the same way, with its node --test part (2 s) in each;
 * - apps/web, 253 s, and apps/api, 170 s: a part each (a shard of one runs it whole);
 * - every other package together, ~230 s: apps/engine 157, apps/mcp 38, the rest under 20 each.
 * A package that grows past its part's share moves into UNIT_SPLIT, or takes more parts there.
 */
const UNIT_SPLIT: readonly { pkg: string; parts: number }[] = [
  { pkg: "./apps/repo", parts: 3 },
  { pkg: "./apps/auth", parts: 2 },
  { pkg: "./apps/web", parts: 1 },
  { pkg: "./apps/api", parts: 1 },
];
const unitEnv = (): Record<string, string> =>
  touches(PAGE_PATHS) ? { UI_TEST_BROWSER: "1" } : { UI_TEST_BROWSER: "0" };
const unitParts: Suite[] = [
  ...UNIT_SPLIT.flatMap(({ pkg, parts }) =>
    Array.from({ length: parts }, (_, i) => ({
      pkg,
      // One part: the package's own test script, as it is (apps/web's is node --test, which has no --shard).
      cmd: [
        "pnpm",
        "--filter",
        pkg,
        "test",
        ...(parts === 1 ? [] : [`--shard=${String(i + 1)}/${String(parts)}`]),
      ] as [string, ...string[]],
    })),
  ),
  {
    pkg: "the rest",
    cmd: [
      "pnpm",
      "-r",
      ...UNIT_SPLIT.flatMap(({ pkg }) => ["--filter", `!${pkg}`]),
      "--no-bail",
      "test",
    ] as [string, ...string[]],
  },
].map(({ cmd }, i) => ({ name: `unit/${String(i + 1)}`, cmd, env: unitEnv }));
const SUITES: Suite[] = [
  // The preflight checks' own tests (machine paths and TypeScript only; the scans run below), and the bin cache's.
  {
    name: "paths",
    cmd: [
      node,
      "--test",
      "--test-reporter=spec",
      "tests/paths/*.test.ts",
      "tests/build/*.test.ts",
    ],
    build: false,
    light: true,
  },
  // githost's Claude Code plugin (plugins/githost): its message and its delivery against a stand-in for githost's wire.
  {
    name: "plugin",
    cmd: [
      node,
      "--test",
      "--test-reporter=spec",
      "plugins/githost/test/*.test.ts",
    ],
    build: false,
    light: true,
  },
  // The brand kit (brand/test): each upload file against its platform's rules, the served icons' sizes, and the
  // vector files against the masters that draw them.
  {
    name: "brand",
    cmd: [node, "--test", "--test-reporter=spec", "brand/test/*.test.ts"],
    build: false,
    light: true,
  },
  { name: "tsc", cmd: ["pnpm", "typecheck"] },
  // The format (oxfmt, .oxfmtrc.json): `pnpm fmt` fixes it, scripts/fmt-rebase.ts carries a branch over the reformat.
  { name: "fmt", cmd: ["pnpm", "fmt:check"], build: false, light: true },
  // oxlint, type-aware: the whole of .oxlintrc.json. After the build, which writes Astro's
  // generated types (apps/web/.astro): run beside it, a fresh checkout linted the content
  // collections as `any` (scripts/astro-types.ts).
  { name: "lint", cmd: ["pnpm", "lint"] },
  // apps/web's in-browser checks (apps/web/test/ui.test.ts: axe and keyboard) run, in the platform
  // browser, only when the change touches pages (PAGE_PATHS); a page-free change starts no Chrome.
  {
    name: "unit",
    cmd: ["pnpm", "-r", "test"],
    env: unitEnv,
  },
  // Its own target dir (<target>/gate-cargo, kept between runs): beside the build stage, tests/serve's
  // cold rebuild and any other cargo in <target>, a test that spawns CARGO_BIN_EXE_* (crates/runner
  // e2e) could find it gone mid-uplift (NotFound, seen only when the build stage rebuilt).
  {
    name: "cargo",
    cmd: ["cargo", "test", "--workspace", "--offline"],
    build: false,
    env: () => ({ CARGO_TARGET_DIR: join(targetDir, "gate-cargo") }),
  },
  ...apiSuites,
  // Its real-browser pass (axe in the platform Chrome) only when the change touches pages.
  {
    name: "web",
    cmd: [node, "tests/web/run.ts", "--serve"],
    prebuilt: true,
    env: () => (touches(PAGE_PATHS) ? {} : { PROGRAM_BROWSER: "" }),
  },
  {
    name: "battery",
    cmd: [node, "tests/battery/run.ts", "--serve"],
    prebuilt: true,
    env: () => ({
      BATTERY_SKIP_LARGE: "1",
      ACCEPTANCE_TOKEN: randomBytes(16).toString("hex"),
    }),
  },
  // Rows read and written per use in Durable Object storage (tests/system/rows.test.ts): held to
  // rows.json, and not to grow with a repository's history. Its own counting serve.
  {
    name: "rows",
    cmd: [node, "--test", "tests/system/rows.test.ts"],
    prebuilt: true,
  },
  // The backup test (tests/backup/run.ts): scripts/backup.ts's export and restore end to end, on a
  // seeded instance and onto a second, empty one. Same version only: there is no data migration.
  { name: "backup", cmd: [node, "tests/backup/run.ts"], prebuilt: true },
  // The scheduled backup (tests/backup/scheduled.ts): backup-scheduled.ts as its Container runs it, with
  // no credential, through BackupEgress's own code and api's instance-export reads, to a locked bucket.
  {
    name: "backup-scheduled",
    cmd: [node, "tests/backup/scheduled.ts"],
    prebuilt: true,
  },
  // Sign-in with GitHub, Google and OIDC against a local mock IdP (tests/signin/): the flows, the
  // join policy, the claim and the refusals; real-browser flows only when the change touches pages.
  {
    name: "signin",
    cmd: [node, "tests/signin/run.ts", "--serve"],
    prebuilt: true,
    env: () =>
      touches(PAGE_PATHS) || touches(["tests/signin/"])
        ? {}
        : { PROGRAM_BROWSER: "" },
  },
  // The real GitHub CLI (pinned; tests/gh/fetch-gh.ts fetches it once per machine) against its own serve.
  { name: "gh", cmd: [node, "tests/gh/run.ts", "--serve"], prebuilt: true },
  // Billing (plans and Stripe on) against Stripe's official stripe-mock (pinned; tests/billing/fetch-pinned.ts
  // fetches it once per machine), with webhook fixtures signed as Stripe signs them, on its own serve.
  {
    name: "billing",
    cmd: [node, "tests/billing/run.ts", "--serve"],
    prebuilt: true,
  },
  // The UI gate (tests/ui/run.ts): every page scripts/ui-pages.ts lists, at 1440 and 390 (by
  // day: the checks measure geometry, which the moods share), answers its expected status and passes the layout checks in the DOM (overflow, things
  // on their line, heads on their sheet's inset). No pixels are compared and no images are taken:
  // a visual change costs no retake (pnpm ui:shots is for looking; scripts/ui-same.ts proves a
  // refactor changes nothing). It runs only when the change touches what it checks (UI_PATHS),
  // else it passes as skipped.
  {
    name: "ui",
    cmd: [node, "tests/ui/run.ts", "--serve", "--rule", "all", "--every-page"],
    prebuilt: true,
    skip: () =>
      touches(UI_PATHS) ? undefined : "no apps/web or tests/ui changes",
  },
  // Its serve builds (it must: it tests a cold engine), and a build of the web UI can't run beside
  // unit's (apps/web/test/ui.test.ts runs `astro build` into the same apps/web/.cloudflare):
  // after unit.
  {
    name: "serve",
    cmd: [node, "tests/serve/run.ts"],
    when: () => existsSync(join(root, "tests/serve/run.ts")),
    after: "unit",
    env: () => ({ GITHOST_BIN_CACHE: "off" }),
  },
  // `pnpm selfhost` short of an account (tests/selfhost/run.ts): its refusals before the first `cf`
  // call, its modules' unit tests, and the images' tags. It needs nothing built, so it starts
  // beside the build rather than after unit, as the old dry run (which built the web UI) had to.
  {
    name: "selfhost",
    cmd: [node, "tests/selfhost/run.ts", "--no-build"],
    build: false,
  },
];

// What the ui suite checks: the web UI, the gate itself, and the seed its pages are shot from.
const PAGE_PATHS = ["apps/web/", "tests/web/", "tests/ui/"];
const UI_PATHS = [
  "apps/web/",
  "tests/ui/",
  "scripts/seed-demo.ts",
  "scripts/seed-ci.ts",
];
/**
 * The files this checkout's change touches: commits since $GATE_BASE (else origin/main), staged,
 * unstaged and untracked. undefined when git can't say, which every caller reads as "everything".
 * A CI job has no origin/main: its workflow passes the merge group's or pull request's base commit
 * as GATE_BASE (.github/workflows/gate.yml).
 */
let changedCache: { files: string[] | undefined } | undefined;
function changedFiles(): string[] | undefined {
  if (changedCache !== undefined) return changedCache.files;
  const git = (...a: string[]): string =>
    execFileSync("git", a, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  try {
    const files = [
      git("diff", "--name-only", `${gateBase}...HEAD`),
      git("diff", "--name-only", "HEAD"),
      git("ls-files", "--others", "--exclude-standard"),
    ]
      .join("\n")
      .split("\n")
      .filter((f) => f !== "");
    changedCache = { files: [...new Set(files)] };
  } catch {
    changedCache = { files: undefined };
  }
  return changedCache.files;
}

/** Whether the change touches any of `paths` ("dir/" or a file). Unknown: yes. */
function touches(paths: string[]): boolean {
  const files = changedFiles();
  if (files === undefined) return true;
  return files.some((f) =>
    paths.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p)),
  );
}

/** What the changes are measured against (touches, checkPaths). */
const gateBase = env("GATE_BASE") ?? "origin/main";

const args = process.argv.slice(2);
/** A flag's value; an empty one ("") reads as not given. */
const opt = (k: string): string | undefined => {
  const i = args.indexOf(k);
  const v = i >= 0 ? args[i + 1] : undefined;
  return v === "" ? undefined : v;
};
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "usage: node scripts/gate.ts [--all | --only a,b] [--except a,b] [--short] [--cargo-jobs N] [--no-api-shards] [--list | --preflight]",
  );
  console.log(
    "  by default, only the suites the change can reach (scripts/gate-reach.ts); --all runs every one",
  );
  console.log("  --only api runs every api shard; --only api/2 runs one");
  console.log(
    `  --only unit/1 … unit/${String(unitParts.length)}: one part of unit each, for CI jobs side by side (unit runs it whole); --unit-parts lists them as JSON`,
  );
  console.log(`suites: ${SUITES.map((s) => s.name).join(", ")}`);
  process.exit(0);
}
// --unit-parts: the names of unit's parts as a JSON array, for a CI matrix to run one per job (gate.yml), so the
// matrix can't drift from the split here.
if (args.includes("--unit-parts")) {
  console.log(JSON.stringify(unitParts.map((s) => s.name)));
  process.exit(0);
}
/** --preflight: the preflight scans alone (land.ts's), then stop. */
const preflightOnly = args.includes("--preflight");
const available = SUITES.filter((s) => s.when === undefined || s.when());
if (args.includes("--list")) {
  for (const s of available)
    console.log(`${s.name}\t${s.cmd.join(" ").replace(node, "node")}`);
  process.exit(0);
}
let chosen = available;
const only = opt("--only");
if (only !== undefined) {
  const names = only
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const is = (s: Suite, n: string): boolean => s.name === n || s.group === n;
  const named = [...SUITES, ...unitParts];
  const unknown = names.filter((n) => !named.some((s) => is(s, n)));
  if (unknown.length > 0) {
    console.error(
      `error: unknown suite ${unknown.join(", ")} (suites: ${named.map((s) => s.name).join(", ")})`,
    );
    process.exit(2);
  }
  const reachable = [...available, ...unitParts];
  const absent = names.filter((n) => !reachable.some((s) => is(s, n)));
  if (absent.length > 0) {
    console.error(`error: ${absent.join(", ")} is not in this checkout`);
    process.exit(2);
  }
  chosen = reachable.filter((s) => names.some((n) => is(s, n)));
}
// --except a,b: what's chosen, less these (by name or group): CI's `rest` job runs the gate as it
// would, reach included, less unit, whose parts run in jobs of their own (gate.yml).
const except = opt("--except");
if (except !== undefined) {
  const names = except
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = names.filter(
    (n) => !SUITES.some((s) => s.name === n || s.group === n),
  );
  if (unknown.length > 0) {
    console.error(`error: --except names no suite ${unknown.join(", ")}`);
    process.exit(2);
  }
  chosen = chosen.filter(
    (s) => !names.some((n) => s.name === n || s.group === n),
  );
}
// --short: of what's chosen, the suites that start no githost and run no cargo tests.
const SHORT = ["tsc", "fmt", "lint", "paths", "plugin", "brand", "unit"];
if (args.includes("--short"))
  chosen = chosen.filter((s) => SHORT.includes(s.group ?? s.name));
const cargoJobs = opt("--cargo-jobs");
// GATE_JOBS: at most this many suites at a time. A finished suite hands its slot to the next waiting one.
const gateJobs =
  Number(process.env.GATE_JOBS) > 0
    ? Math.floor(Number(process.env.GATE_JOBS))
    : Infinity;
let active = 0;
const queued: (() => void)[] = [];
async function slot(): Promise<() => void> {
  if (active < gateJobs) active++;
  else await new Promise<void>((r) => queued.push(r));
  return () => {
    const next = queued.shift();
    if (next !== undefined) next();
    else active--;
  };
}
// Suites with nothing to check pass as skipped, before anything is built for them: those the
// change can't reach (unless --all or --only chose them), and those with a reason of their own.
const all = args.includes("--all");
const changed = changedFiles();
const reach = changed === undefined ? undefined : reached(changed);
const unreached = (s: Suite): string | undefined => {
  if (all || only !== undefined || reach === undefined) return undefined;
  // tsc, fmt and lint aren't in EVERY: they read every file, so they always run.
  const key = EVERY.find((n) => n === (s.group ?? s.name));
  if (key === undefined || reach.has(key)) return undefined;
  return "the change doesn't reach it";
};
if (!all && only === undefined)
  console.log(
    reach === undefined
      ? "gate: every suite (git couldn't say what changed)"
      : `gate: ${changed?.length ?? 0} changed file(s) reach ${reach.size > 0 ? [...reach].join(", ") : "no suite beyond tsc, fmt and lint"} (--all for every suite)`,
  );
const skipped: Result[] = [];
chosen = chosen.filter((s) => {
  const why = unreached(s) ?? (all ? undefined : s.skip?.());
  if (why !== undefined)
    skipped.push({
      name: s.name,
      ok: true,
      secs: "0",
      log: `skipped (${why})`,
    });
  return why === undefined;
});

/**
 * --plan: what this gate would run, as a JSON list of shell commands, each one machine's work, for
 * running elsewhere: the program's away.ts runs each on a GitHub machine of its own, so a full gate
 * costs this machine nothing. The suites are those chosen above (reach, --all, --only, --except),
 * named explicitly (`--only`), so a machine without this checkout's base runs exactly them. Short
 * suites share a machine; unit goes in its parts, each on its own, as CI runs it (gate.yml), and only
 * those whose packages the change reaches (unitReach).
 */
if (args.includes("--plan")) {
  const names = new Set(chosen.map((s) => s.name));
  const MACHINES: readonly (readonly string[])[] = [
    ["tsc", "fmt", "lint", "paths", "plugin", "brand", "selfhost"],
    ["cargo"],
    ["api/1", "api/2", "api"],
    ["web", "battery", "gh"],
    ["billing", "backup", "backup-scheduled", "rows"],
    ["serve"],
    ["ui", "signin"],
  ];
  const plan: string[][] = [];
  if (names.delete("unit")) {
    // Only the parts whose package the change reaches, unless every suite was asked for by name.
    const dirs =
      all || only !== undefined || changed === undefined
        ? undefined
        : unitReach(changed, workspace(root));
    const own = UNIT_SPLIT.flatMap(({ pkg, parts }) =>
      Array.from({ length: parts }, () => pkg.slice(2)),
    );
    const rest = [...(dirs ?? [])].some((d) => !own.includes(d));
    plan.push(
      ...unitParts
        .filter((_, i) => {
          const dir = own[i];
          if (dirs === undefined) return true;
          return dir === undefined ? rest : dirs.has(dir);
        })
        .map((u) => [u.name]),
    );
  }
  for (const m of MACHINES) {
    const here = m.filter((n) => names.delete(n));
    if (here.length > 0) plan.push(here);
  }
  // Anything named nowhere above (a suite added later) gets a machine of its own.
  for (const n of names) plan.push([n]);
  console.log(
    JSON.stringify(
      plan.map((m) => `node scripts/gate.ts --only ${m.join(",")}`),
    ),
  );
  process.exit(0);
}

// Preflight, before anything else: nothing named node_modules is tracked (a symlink by that name once was: .gitignore's
// "node_modules" matches it, "node_modules/" only a directory).
// Cheap, so it runs before the run dir.
{
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  }).split("\0");
  const bad = tracked.filter((p) => p.split("/").includes("node_modules"));
  if (bad.length > 0) {
    console.error(
      `error: tracked paths under node_modules (git rm --cached them):\n  ${bad.slice(0, 20).join("\n  ")}`,
    );
    process.exit(1);
  }
  // No machine paths (scripts/paths.ts): the tracked tree, and the messages of the commits being
  // landed. A line that must show a real shape carries `paths-ok`; prefer <checkout> or $ROOT.
  const paths = checkPaths(root, gateBase);
  if (paths.length > 0) {
    console.error(
      `error: machine paths (use a placeholder such as <checkout> or $ROOT, or mark a line that must show one with paths-ok):\n  ${paths.slice(0, 50).join("\n  ")}`,
    );
    process.exit(1);
  }
  // TypeScript only, held to its checks (scripts/sources.ts): no .js, .mjs, .cjs, .jsx, .mts or .cts
  // outside node_modules, and in code no double cast through unknown and no lint or compiler directive.
  const sources = checkSources(root);
  if (sources.length > 0) {
    console.error(
      `error: not TypeScript, or TypeScript with its checks turned off (see scripts/sources.ts):\n  ${sources.slice(0, 50).join("\n  ")}`,
    );
    process.exit(1);
  }
  if (preflightOnly) {
    console.log("gate: preflight clean");
    process.exit(0);
  }
}

const t0 = performance.now();
const secs = (t: number): string => ((performance.now() - t) / 1000).toFixed(0);
const say = (s: string): void =>
  console.log(`[gate ${secs(t0).padStart(4)}s] ${s}`);
// resolve(): a relative TMPDIR would otherwise be read from each suite's own cwd (apps/…) and
// leave the run's dirs inside the checkout, where `git add` sweeps them up.
const runs = resolve(tmpdir());
/** A gate's run directory is kept a day, for its logs; anything older is a gate that was killed. */
const RUN_KEEP_MS = 86_400_000;
for (const name of readdirSync(runs))
  if (name.startsWith("githost-gate-"))
    try {
      if (Date.now() - statSync(join(runs, name)).mtimeMs > RUN_KEEP_MS)
        rmSync(join(runs, name), { recursive: true, force: true });
    } catch {}
const run = mkdtempSync(join(runs, "githost-gate-"));
say(`run dir ${run}`);
const bin = join(run, "bin");
/** Each running suite's TMPDIR: removed when it ends, or by the exit handler if the gate stops first. */
const scratch = new Set<string>();

// Every suite runs in its own process group: stopping the gate stops the serves they started.
const live = new Set<ChildProcess>();
let stopping = false;
function stopAll(code: number): void {
  if (stopping) return;
  stopping = true;
  stopBuilds();
  for (const c of live)
    try {
      process.kill(-c.pid!, "SIGTERM");
    } catch {}
  // The suites' own handlers stop their serves; give them the ~10 s serve needs, then kill.
  setTimeout(
    () => {
      for (const c of live)
        try {
          process.kill(-c.pid!, "SIGKILL");
        } catch {}
      process.exit(code);
    },
    live.size > 0 ? 12_000 : 0,
  ).unref();
  if (live.size === 0) process.exit(code);
}
for (const [sig, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.on(sig, () => stopAll(code));
process.on("exit", () => {
  for (const c of live)
    try {
      process.kill(-c.pid!, "SIGKILL");
    } catch {}
  for (const dir of [...scratch, bin])
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
});

const results: Result[] = [...skipped];
for (const r of skipped) say(`${r.name}: ${r.log}`);
if (chosen.length === 0) finish();

/** A turn on the shared machine (scripts/turns.ts), its wait said in the gate's own lines. */
const turn = (what: string): Promise<Turn> =>
  takeTurn({
    what: `gate-${what}`,
    say: (l) => say(`${what}: ${l}`),
  });

// 1. One build. Suites that don't need it (cargo test: its own target dir) start now, beside it.
const early = chosen.filter((s) => s.build === false).map(runSuite);
// The build and the prebuild after it share one turn: cargo, wasm and Astro, then the split
// system's Workers. Their processes inherit the turn's share of the cores, through the environment.
const buildTurn = chosen.some((s) => s.build !== false)
  ? await turn("build")
  : undefined;
const outside: Record<string, string | undefined> = {};
for (const [k, v] of Object.entries(buildTurn?.env ?? {})) {
  outside[k] = process.env[k];
  process.env[k] = v;
}
/** The build's turn given back, and the environment as it was before it. */
function endBuildTurn(): void {
  for (const [k, v] of Object.entries(outside))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  buildTurn?.release();
}
if (chosen.some((s) => s.build !== false)) {
  const tb = performance.now();
  const log = join(run, "build.log");
  say(`build (log ${log})`);
  // build.ts writes to stderr; send it to the log.
  const out = createWriteStream(log);
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = out.write.bind(out);
  let ok = true;
  try {
    await build();
  } catch (e) {
    ok = false;
    out.write(`${(e as Error).message}\n`);
  } finally {
    process.stderr.write = write;
  }
  results.push({ name: "build", ok, secs: secs(tb), log });
  say(`build ${ok ? "done" : "FAILED"} in ${secs(tb)}s`);
  if (!ok) {
    endBuildTurn();
    results.push(...(await Promise.all(early)));
    finish();
  }
}
mkdirSync(bin);
if (chosen.some((s) => s.prebuilt === true)) {
  for (const n of ["githost-engine", "githost-runner"])
    copyFileSync(join(targetDir, "release", n), join(bin, n));
  // The web UI's Build Output, which serve reads as <bin>/web/.cloudflare/output (scripts/serve-system.ts).
  cpSync(
    join(root, "apps/web/.cloudflare/output"),
    join(bin, "web/.cloudflare/output"),
    { recursive: true },
  );
  // The split system beside them, for serve:system. After that copy: both build apps/web. In a
  // process of its own, since its Worker builds block the one they run in.
  const tb = performance.now();
  const log = join(run, "prebuild.log");
  say(`prebuild: the split system (log ${log})`);
  const ok = await new Promise<boolean>((resolve) => {
    const out = createWriteStream(log);
    const c = spawn(node, ["scripts/prebuild.ts", bin], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    live.add(c);
    c.stdout.pipe(out, { end: false });
    c.stderr.pipe(out, { end: false });
    c.on("error", (e) => out.write(`${e.message}\n`));
    c.on("close", (code) => {
      live.delete(c);
      out.end();
      resolve(code === 0);
    });
  });
  results.push({ name: "prebuild", ok, secs: secs(tb), log });
  say(`prebuild ${ok ? "done" : "FAILED"} in ${secs(tb)}s`);
  if (!ok) {
    endBuildTurn();
    results.push(...(await Promise.all(early)));
    finish();
  }
}
endBuildTurn();

// 2. The suites, all at once, or GATE_JOBS at a time (function declarations: the early ones start before the build).
function runSuite(s: Suite): Promise<Result> {
  return slot().then(async (release) => {
    // Its turn on the machine first, unless it's light; its time is counted from when it starts.
    const held =
      s.light === true ? { env: {}, release: () => {} } : await turn(s.name);
    // A gate being stopped starts nothing more: a suite it started now would miss the SIGTERM
    // stopAll already sent, and its serve (pnpm runs it in a process group of its own) would
    // outlive the SIGKILL that follows.
    return (
      stopping
        ? Promise.resolve({
            name: s.name,
            ok: false,
            secs: "0",
            log: "",
            why: "the gate was stopped",
          })
        : runSuiteNow(s, held.env)
    ).finally(() => {
      held.release();
      release();
    });
  });
}
function runSuiteNow(
  s: Suite,
  turnEnv: Record<string, string>,
): Promise<Result> {
  return new Promise((resolve) => {
    const ts = performance.now();
    const file = s.name.replace("/", "-");
    const log = join(run, `${file}.log`);
    const tmp = join(run, file);
    mkdirSync(tmp);
    scratch.add(tmp);
    // npm_config_manage_package_manager_versions=false: the suites run scripts (`pnpm typecheck`,
    // `pnpm -r test`) but never install, so whichever pnpm runs them will do. Without it, a pnpm
    // other than package.json's packageManager would switch to the pinned one first: a download
    // (no network after install) into its home directory (not writable everywhere a gate runs).
    // Installs still honor the pin.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: tmp,
      npm_config_manage_package_manager_versions: "false",
      ...turnEnv,
      ...(s.env?.() ?? {}),
    };
    delete env.PORT;
    if (s.prebuilt === true) env.GITHOST_PREBUILT = bin;
    else delete env.GITHOST_PREBUILT;
    if (s.name === "cargo" && cargoJobs !== undefined)
      env.CARGO_BUILD_JOBS = cargoJobs;
    const out = createWriteStream(log);
    const [cmd, ...args] = s.cmd;
    const c = spawn(cmd, args, {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    live.add(c);
    c.stdout.pipe(out, { end: false });
    c.stderr.pipe(out, { end: false });
    say(`${s.name} started (log ${log})`);
    const done = (code: number | null, why: string): void => {
      live.delete(c);
      out.end();
      // The suite's processes are gone or going; its serves removed their own state. Whatever
      // is left in its TMPDIR is scratch.
      try {
        process.kill(-c.pid!, "SIGKILL");
      } catch {}
      rmSync(tmp, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      scratch.delete(tmp);
      const r = { name: s.name, ok: code === 0, secs: secs(ts), log, why };
      say(`${s.name} ${r.ok ? "passed" : `FAILED (${why})`} in ${r.secs}s`);
      resolve(r);
    };
    c.on("error", (e) => done(-1, e.message));
    c.on("close", (code, sig) => done(code, sig ?? `exit ${code}`));
  });
}
const started = new Map<string, Promise<Result>>();
for (const s of chosen.filter((s) => s.build !== false)) {
  const dep = s.after === undefined ? undefined : started.get(s.after);
  started.set(
    s.name,
    dep !== undefined ? dep.then(() => runSuite(s)) : runSuite(s),
  );
}
results.push(...(await Promise.all([...early, ...started.values()])));
finish();

function finish(): never {
  const wall = secs(t0);
  console.log("\nsuite     result  time   log");
  for (const r of results)
    console.log(
      `${r.name.padEnd(9)} ${(r.ok ? "pass" : "FAIL").padEnd(7)} ${`${r.secs}s`.padStart(5)}  ${r.log}`,
    );
  const failed = results.filter((r) => !r.ok);
  const skipped = available
    .filter((s) => !chosen.includes(s))
    .map((s) => s.name);
  console.log(
    `\n${failed.length > 0 ? `FAILED: ${failed.map((r) => r.name).join(", ")}` : "all passed"} in ${wall}s` +
      (skipped.length > 0 ? ` (not run: ${skipped.join(", ")})` : ""),
  );
  // In a CI job (GITHUB_ACTIONS), the run dir goes with the job's directory: put each failed
  // suite's last lines in the job's log, folded, so the failure can be read where it's reported.
  if (process.env.GITHUB_ACTIONS === "true") {
    for (const r of failed) {
      if (!existsSync(r.log)) continue;
      const lines = readFileSync(r.log, "utf8").split("\n");
      // Its FAIL lines first (a suite's summary tables can push them out of any tail), then the tail.
      const fails = lines
        .filter((l) => /^\s*(FAIL|not ok)\b/.test(l))
        .slice(0, 50);
      console.log(
        `::group::${r.name}: ${fails.length} FAIL lines, then the last ${Math.min(lines.length, 150)} of ${lines.length} log lines`,
      );
      if (fails.length > 0) console.log(`${fails.join("\n")}\n----`);
      console.log(lines.slice(-150).join("\n"));
      console.log("::endgroup::");
      console.log(
        `::error title=gate: ${r.name} failed::${r.why ?? "failed"}; its log's last lines are in the group above`,
      );
    }
  }
  rmSync(bin, { recursive: true, force: true });
  process.exit(failed.length > 0 ? 1 : 0);
}
