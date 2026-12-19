#!/usr/bin/env node
// The unit tests that bear on a change: what a push to main runs (.github/workflows/push.yml).
//
//   node scripts/affected.ts [--list]
//
// The same choice a landing and a pull request make (scripts/bearing.ts, what changed since $GATE_BASE),
// and MOST of them at most: each change was checked before it landed, and every suite runs at night.
// --list prints the files and runs nothing. Node built-ins only.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bearing } from "./bearing.ts";
import { changedFiles } from "./changed.ts";
import { env } from "./env.ts";

/** A push runs this many at most: a wide merge would otherwise run most of the tests again. */
const MOST = 20;

/**
 * How long one package's group may take. A push's job has 15 minutes for everything; a group that
 * hangs (a server a test left running) is stopped and named, rather than the job timing out silent.
 */
const GROUP_MS = 6 * 60_000;

/** A test that builds a native crate with cargo: a push's machine has no toolchain, so it runs at night. */
const NATIVE = /\b(?:execFileSync|spawnSync|spawn|execFile)\(\s*"cargo"/;

const root = join(import.meta.dirname, "..");
const TEST = /^((?:apps|packages)\/[^/]+)\/(test\/.*\.test\.tsx?)$/;

const base = env("GATE_BASE") ?? "origin/main";
const changed = changedFiles(root, base);
if (changed === undefined) {
  console.error(`affected: git can't say what changed since ${base}`);
  process.exit(2);
}
const bears = bearing(root, changed).run.filter((t) => TEST.test(t));
const native = bears.filter((t) =>
  NATIVE.test(readFileSync(join(root, t), "utf8")),
);
const all = bears.filter((t) => !native.includes(t));
const tests = all.slice(0, MOST);
console.log(
  `${String(all.length)} test files affected${all.length > MOST ? `; running ${String(MOST)}, the rest at night` : ""}`,
);
for (const t of tests) console.log(`  ${t}`);
for (const t of native)
  console.log(`  ${t}: builds a native crate, so at night`);
if (process.argv.includes("--list")) process.exit(0);
const runs = new Map<string, string[]>();
for (const t of tests) {
  const [, dir = "", file = ""] = TEST.exec(t) ?? [];
  // A test of the Workers runtime runs under its package's vitest; the rest are node's own.
  const vitest = /from "vitest"/.test(readFileSync(join(root, t), "utf8"));
  const key = `${dir} ${vitest ? "vitest" : "node"}`;
  runs.set(key, [...(runs.get(key) ?? []), file]);
}
const failed: string[] = [];
for (const [key, list] of runs) {
  const [dir = "", runner] = key.split(" ");
  const cmd =
    runner === "vitest"
      ? ["pnpm", "exec", "vitest", "run", ...list]
      : ["node", "--test", "--test-reporter=spec", ...list];
  const began = Date.now();
  const { status, stdout, error } = spawnSync(
    "sh",
    ["-c", 'exec "$@" 2>&1', "sh", ...cmd],
    {
      cwd: join(root, dir),
      encoding: "utf8",
      maxBuffer: 1 << 28,
      timeout: GROUP_MS,
      killSignal: "SIGKILL",
    },
  );
  const took = `${String(Math.round((Date.now() - began) / 1000))} s`;
  const timedOut =
    (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const said = `${stdout ?? ""}`;
  if (status === 0) {
    process.stdout.write(said);
    console.log(`ok    ${key} (${took})`);
  } else
    failed.push(
      `${said}\nFAIL  ${key}: ${timedOut ? `still running after ${took}, stopped` : `exit ${String(status)}`} (${took})\n`,
    );
}
// Failures last, where the gate's summary of the log shows them.
for (const out of failed) process.stdout.write(out);
process.exitCode = failed.length > 0 ? 1 : 0;
