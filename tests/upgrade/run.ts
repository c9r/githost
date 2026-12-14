#!/usr/bin/env node
// The upgrade test (docs/selfhost/upgrading.md, "How upgrades are proven"): state written by an older githost,
// served by this code, is all still there and still works; and the older githost can still serve it
// afterwards (expand, then contract: rolling back is an operator's first move on a bad day).
//
//   node tests/upgrade/run.ts            (the gate runs it; GITHOST_PREBUILT is honored for this code)
//
// 1. The baseline (tests/upgrade/baseline.json: a githost commit) is checked out with `git archive`
//    into <cache>/<commit>, installed offline and built, once per machine per baseline, under a lock.
//    <cache> is GITHOST_UPGRADE_CACHE, else <cargo target>/upgrade.
// 2. Also once: the baseline is served with a fresh state, seeded through its API and git
//    (seed.ts), and read back (snapshot.ts). The state, the manifest and the snapshot are kept.
// 3. Every run: a copy of that state is served by this code. The snapshot must match (nothing seeded
//    missing or changed; new fields are fine).
// 4. The baseline then serves the state this code migrated, and its snapshot must match again.
// 5. This code serves it once more: it must still take writes (exercise.ts); a seeded repository's
//    export must restore whole on this instance and on a second, empty one (export-check.ts); and
//    the objects it makes now, restored ones too, must have the same schema as the ones it upgraded
//    (schema.ts).
//
// Re-pinning when a release is tagged: put the tag's commit in baseline.json. The next run builds and
// seeds it. seed.ts may only use what the baseline serves.
import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { Manifest } from "./seed.ts";
import type { Snapshot } from "./snapshot.ts";
import { servePort } from "../port.ts";
import { seed } from "./seed.ts";
import { snapshot, compare, humanKinds } from "./snapshot.ts";
import { exercise } from "./exercise.ts";
import { schemaDrift } from "./schema.ts";
import { exportRestoreCheck } from "./export-check.ts";
import { serveSlot } from "../../scripts/serve-slots.ts";
import { unsettledCi } from "./settled.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const { commit, back } = JSON.parse(
  readFileSync(join(here, "baseline.json"), "utf8"),
) as { commit: string; back?: { for?: string; skip?: string } };
// A contract release's pin may skip the rollback check (step 3), with its reason, for exactly that
// baseline: a re-pin that forgets to remove it fails rather than skipping for ever.
if (back !== undefined && back.for !== commit) {
  console.error(
    "upgrade: back.skip belongs to another baseline: remove it from tests/upgrade/baseline.json",
  );
  process.exit(1);
}
/** The environment variable `k`, or `fallback` where it's unset or empty. */
const envOr = (k: string, fallback: string): string => {
  const v = process.env[k] ?? "";
  return v !== "" ? v : fallback;
};
const targetDir = resolve(root, envOr("CARGO_TARGET_DIR", "target"));
const cache = resolve(
  envOr("GITHOST_UPGRADE_CACHE", join(targetDir, "upgrade")),
);
const old = join(cache, commit);
const work = mkdtempSync(join(tmpdir(), "githost-upgrade-"));
const TOKEN = randomBytes(16).toString("hex");
/** How long the seed waits for CI to settle: a pending dispatch backs off up to 5 min between tries. */
const SETTLE_MS = 600_000;
const log = (s: string) => process.stderr.write(`[upgrade] ${s}\n`);
const since = (t0: number) =>
  `${((performance.now() - t0) / 1000).toFixed(1)}s`;
const serves = new Set<ChildProcess>();

function sh(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
  log(`${opts.cwd ?? root}$ ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { stdio: ["ignore", "inherit", "inherit"], ...opts });
}

/** A directory lock beside `dir` (mkdir is atomic); a lock whose owner died is taken over. */
async function locked(dir: string, fn: () => Promise<void>) {
  const lock = `${dir}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  for (let said = false; ;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(process.pid));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // The owner's pid, or 0 where the file is missing, empty or not a number.
      let pid = 0;
      try {
        const n = Number(readFileSync(join(lock, "pid"), "utf8"));
        if (!Number.isNaN(n)) pid = n;
      } catch {}
      // No pid yet counts as alive: its owner may be writing it.
      let alive = pid === 0;
      try {
        if (pid !== 0) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch (k) {
        alive = (k as NodeJS.ErrnoException).code === "EPERM";
      }
      if (!alive) rmSync(lock, { recursive: true, force: true });
      else {
        if (!said) {
          log(`waiting for pid ${pid !== 0 ? pid : "?"} (${lock})`);
          said = true;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** A script of the githost at `tree`: .ts since step 1 of the TypeScript change, .mjs before it (the baseline). */
const script = (tree: string, name: string) =>
  existsSync(join(tree, `scripts/${name}.ts`))
    ? `scripts/${name}.ts`
    : `scripts/${name}.mjs`;

/** The baseline checked out, installed and built (once per machine per baseline). */
async function prepareBaseline() {
  if (existsSync(join(old, ".built"))) return;
  await locked(old, async () => {
    if (existsSync(join(old, ".built"))) return;
    const t0 = performance.now();
    rmSync(old, { recursive: true, force: true });
    mkdirSync(old, { recursive: true });
    log(`building baseline ${commit} in ${old} (once per machine; minutes)`);
    execFileSync(
      "sh",
      ["-c", `git archive --format=tar ${commit} | tar -x -C "${old}"`],
      { cwd: root, stdio: "inherit" },
    );
    // Its own cargo target, shared by every baseline, so dependencies build once.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CARGO_TARGET_DIR: join(cache, "target"),
      GITHOST_SKIP_PREBUILD: "1",
    };
    delete env.GITHOST_PREBUILT;
    sh("pnpm", ["install", "--frozen-lockfile", "--offline"], {
      cwd: old,
      env,
    });
    sh(process.execPath, [script(old, "build")], { cwd: old, env });
    writeFileSync(join(old, ".built"), new Date().toISOString() + "\n");
    log(`baseline built in ${since(t0)}`);
  });
}

/** Serve `checkout` on `state`; resolves to {base, stop} once it prints "ready". */
async function serve(
  checkout: string,
  state: string,
  label: string,
): Promise<{ base: string; stop: () => Promise<void> }> {
  const port = await servePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    ACCEPTANCE_TOKEN: TOKEN,
    GITHOST_STATE_DIR: state,
  };
  if (checkout !== root) {
    delete env.GITHOST_PREBUILT;
    env.CARGO_TARGET_DIR = join(cache, "target");
  }
  const logPath = join(work, `serve-${label}.log`);
  await serveSlot();
  const child = spawn(process.execPath, [script(checkout, "serve")], {
    cwd: checkout,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  serves.add(child);
  const t0 = performance.now();
  await new Promise<void>((ok, fail) => {
    const timer = setTimeout(
      () => fail(new Error(`${label}: no "ready" in 15 min (log ${logPath})`)),
      15 * 60_000,
    );
    for (const s of [child.stdout, child.stderr])
      createInterface({ input: s }).on("line", (l) => {
        appendFileSync(logPath, l + "\n");
        if (s === child.stdout && l.includes("ready")) {
          clearTimeout(timer);
          ok();
        }
      });
    child.on(
      "exit",
      (code, sig) => (
        clearTimeout(timer),
        fail(
          new Error(
            `${label}: serve exited (${sig ?? code}) before ready; log ${logPath}`,
          ),
        )
      ),
    );
  });
  log(`${label}: serving on ${port} after ${since(t0)}`);
  const stop = () =>
    new Promise<void>((done) => {
      serves.delete(child);
      if (child.exitCode !== null || child.signalCode !== null) return done();
      child.removeAllListeners("exit");
      const t = setTimeout(() => (killGroup(child, "SIGKILL"), done()), 30_000);
      child.once("exit", () => (clearTimeout(t), done()));
      killGroup(child, "SIGTERM");
    });
  return { base: `http://127.0.0.1:${port}`, stop };
}
function killGroup(c: ChildProcess, sig: NodeJS.Signals) {
  try {
    process.kill(-c.pid!, sig);
  } catch {}
}

/**
 * The baseline's seeded state, manifest and snapshot: once per machine per baseline and per
 * version of seed.ts and snapshot.ts (an edit to either seeds again, rather than comparing
 * against a snapshot the edited code didn't take).
 */
async function seeded() {
  const h = createHash("sha256");
  for (const f of ["seed.ts", "snapshot.ts"])
    h.update(readFileSync(join(here, f)));
  const dir = join(old, `seeded-${h.digest("hex").slice(0, 12)}`);
  // A seed taken while its workflow run was still moving would differ from every later snapshot
  // (its waiting_for_runner tries, its check run's status): never trust one, seed again.
  const unfinished = () => {
    const m = JSON.parse(
      readFileSync(join(dir, "manifest.json"), "utf8"),
    ) as Manifest;
    return (
      m.incomplete !== undefined ||
      m.notes.some((n: string) => /^workflow run not completed/.test(n))
    );
  };
  // A seed cached before CI settled (settled.ts) moves when served, by the cache's age: seeded again.
  const good = () =>
    existsSync(join(dir, "snapshot.json")) &&
    !unfinished() &&
    unsettledCi(join(dir, "state")).length === 0;
  if (good()) return dir;
  await locked(dir, async () => {
    if (good()) return;
    if (existsSync(dir))
      log(
        `the cached seed ${dir} recorded an unfinished workflow run, or CI unsettled: seeding again`,
      );
    rmSync(dir, { recursive: true, force: true });
    const t0 = performance.now();
    const tmp = join(work, "seeding");
    const state = join(tmp, "state");
    mkdirSync(state, { recursive: true });
    const host = await serve(old, state, "baseline-seed");
    let manifest: Manifest, snap: Snapshot;
    try {
      manifest = await seed({
        base: host.base,
        admin: TOKEN,
        work: join(tmp, "git"),
      });
      if (manifest.incomplete !== undefined)
        throw new Error(
          `the baseline's seed didn't finish its workflow run (${manifest.incomplete}); nothing cached, run again when the machine is less loaded`,
        );
      // Every run finished and no dispatch waiting, not only the seed's own workflow run: what's
      // cached must give CI's alarm nothing to do, however old the cache gets.
      const tw = Date.now();
      let left = unsettledCi(state);
      while (left.length > 0 && Date.now() - tw < SETTLE_MS) {
        await new Promise((r) => setTimeout(r, 1000));
        left = unsettledCi(state);
      }
      if (left.length > 0)
        throw new Error(
          `the baseline's CI didn't settle within ${SETTLE_MS / 1000} s (${left.join("; ")}); nothing cached, run again when the machine is less loaded`,
        );
      log(`CI settled ${Date.now() - tw} ms after seeding`);
      snap = await snapshot({
        base: host.base,
        admin: TOKEN,
        manifest,
        work: join(tmp, "snap"),
      });
    } finally {
      await host.stop();
    }
    // The engine's directory is a cache (packs live in R2): not part of an instance's state.
    rmSync(join(state, "engine"), { recursive: true, force: true });
    writeFileSync(
      join(tmp, "manifest.json"),
      JSON.stringify(manifest, null, 2),
    );
    writeFileSync(join(tmp, "snapshot.json"), JSON.stringify(snap, null, 2));
    rmSync(join(tmp, "git"), { recursive: true, force: true });
    rmSync(join(tmp, "snap"), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
    log(`baseline seeded in ${since(t0)}`);
  });
  return dir;
}

const failures: string[] = [];
function check(what: string, diffs: string[]) {
  if (diffs.length > 0) {
    failures.push(
      `${what}:\n  ${diffs.slice(0, 40).join("\n  ")}${diffs.length > 40 ? `\n  … and ${diffs.length - 40} more` : ""}`,
    );
    log(`FAIL ${what} (${diffs.length})`);
  } else log(`ok   ${what}`);
}

async function main() {
  const t0 = performance.now();
  log(`baseline ${commit}; cache ${cache}`);
  await prepareBaseline();
  const dir = await seeded();
  const manifest = JSON.parse(
    readFileSync(join(dir, "manifest.json"), "utf8"),
  ) as Manifest;
  const before = JSON.parse(
    readFileSync(join(dir, "snapshot.json"), "utf8"),
  ) as Snapshot;
  const state = join(work, "state");
  cpSync(join(dir, "state"), state, { recursive: true });

  // Forward: this code on the baseline's state.
  const cur = await serve(root, state, "current");
  try {
    const now = await snapshot({
      base: cur.base,
      admin: TOKEN,
      manifest,
      work: join(work, "snap-current"),
    });
    check(
      "this code serves everything the baseline wrote",
      compare(before, now),
    );
    check(
      'no kind this code serves says "human" (users-and-agents: a person is "user")',
      humanKinds(now).map((p) => `${p}: still "human"`),
    );
  } finally {
    await cur.stop();
  }

  // Back: the baseline on the state this code migrated (a rollback), unless this pin's contract
  // makes that impossible (baseline.json `back.skip`): then it says so, and never claims "ok".
  const skip = back?.skip ?? "";
  if (skip !== "") log(`skip the baseline serving the migrated state: ${skip}`);
  else {
    const rb = await serve(old, state, "baseline-after");
    try {
      const then = await snapshot({
        base: rb.base,
        admin: TOKEN,
        manifest,
        work: join(work, "snap-back"),
      });
      check(
        "the baseline still serves the state this code migrated",
        compare(before, then),
      );
    } finally {
      await rb.stop();
    }
  }

  // Forward again (after a rollback, the upgrade is retried): writes, and fresh objects' schema.
  const again = await serve(root, state, "current-again");
  try {
    check(
      "this code still takes writes on upgraded state",
      await exercise({
        base: again.base,
        admin: TOKEN,
        manifest,
        work: join(work, "exercise"),
      }),
    );
    const empty = join(work, "empty-state");
    mkdirSync(empty, { recursive: true });
    check(
      "an export of an upgraded repository restores whole, here and on another instance",
      await exportRestoreCheck({
        base: again.base,
        admin: TOKEN,
        manifest,
        work: join(work, "export"),
        serveEmpty: () => serve(root, empty, "empty"),
      }),
    );
  } finally {
    await again.stop();
  }
  check(
    "objects made now have the schema of the ones upgraded",
    schemaDrift(join(state, "wrangler")),
  );
  log(`done in ${since(t0)}`);
}

async function cleanup() {
  await Promise.all(
    [...serves].map(
      (c) =>
        new Promise<void>(
          (done) => (
            c.once("exit", () => done()),
            killGroup(c, "SIGTERM"),
            setTimeout(done, 30_000)
          ),
        ),
    ),
  );
}
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
  process.on(
    sig,
    () =>
      void (async () => {
        log(`${sig}: stopping`);
        await cleanup();
        process.exit(130);
      })(),
  );

try {
  await main();
} catch (e) {
  failures.push(`error: ${(e as Error).stack ?? String(e)}`);
}
await cleanup();
if (failures.length > 0) {
  console.log(
    `upgrade: FAIL (baseline ${commit}; logs in ${work})\n\n${failures.join("\n\n")}`,
  );
  process.exit(1);
}
rmSync(work, { recursive: true, force: true });
console.log(`upgrade: ok (baseline ${commit})`);
