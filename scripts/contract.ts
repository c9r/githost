#!/usr/bin/env node
// The gateway–engine contract across one deploy (ARCHITECTURE.md "Across a deploy"): a running
// engine keeps its image until it stops, so after a deploy this checkout's gateway talks to the
// engines of the commit it replaced, and after a rollback the reverse. This runs both pairings:
//
//   1. this checkout's gateway and tests with the other commit's engine;
//   2. the other commit's gateway and tests with this checkout's engine.
//
//   node scripts/contract.ts --other <commit> [--shard acceptance,core]
//
// `--other`: CI passes what githost.ai runs, its newest deploy tag
// (deployed/githost.ai/<YYYYMMDD-HHMM>-<sha>), else the newest release tag (gate.yml); a deploy
// passes the commit its instance last deployed, from its own record (scripts/selfhost), and
// refuses to go out if this fails. A deploy adds a tag; none is ever moved. `--shard`: the tests/api parts to run each way (default `acceptance`: a real clone and
// push through the engine, plus the subrequest and budget checks every --serve run ends with).
//
// The other commit is unpacked with `git archive` (no worktree), installed offline from the pnpm
// store, and built by its own scripts/build.ts on a target directory of its own
// (<target>/contract), so this checkout's binaries are never overwritten and the other side's
// build stays incremental between runs. The bin cache (scripts/bin-cache.ts) supplies binaries
// another checkout already built from the same sources. Each pairing is a serve with
// GITHOST_PREBUILT (scripts/serve.ts): the engine from one side, the runner and web UI from the
// side whose gateway runs. Exit status 0 iff both pairings pass. Node built-ins only.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
const log = (s: string) => process.stderr.write(`[contract] ${s}\n`);

const { values } = parseArgs({
  options: {
    other: { type: "string" },
    shard: { type: "string", default: "acceptance" },
    keep: { type: "boolean", default: false },
  },
});
const otherRef = values.other;
if (otherRef === undefined || otherRef === "") {
  log("usage: node scripts/contract.ts --other <commit> [--shard parts]");
  process.exit(2);
}
const shard = values.shard;
const sha = execFileSync(
  "git",
  ["rev-parse", "--verify", `${otherRef}^{commit}`],
  {
    cwd: root,
    encoding: "utf8",
  },
).trim();

const targetOf = (dir: string, override?: string) =>
  resolve(dir, override ?? process.env.CARGO_TARGET_DIR ?? "target");
const headTarget = targetOf(root);
const otherTarget = join(headTarget, "contract");

const scratch = mkdtempSync(join(tmpdir(), "githost-contract-"));
const other = join(scratch, "other");

/** Run a command to completion with its output on ours; throw if it fails. */
function run(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
): void {
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (r.status !== 0)
    throw new Error(
      `${cmd} ${args.join(" ")} (in ${cwd}) exited ${r.status ?? r.signal}`,
    );
}

/** A GITHOST_PREBUILT directory: `engine`'s engine, `rest`'s runner and web UI. */
function prebuilt(
  name: string,
  engine: { target: string },
  rest: { dir: string; target: string },
): string {
  const bin = join(scratch, name);
  mkdirSync(bin);
  // serve starts only an engine built from its own checkout's sources (build.ts staleBinary, which
  // asks the binary `--source-hash`): the guard that keeps a stale build out of a test run. Here
  // the other side's engine is the point, so a shim answers that question with the hash the
  // serving side expects and runs the real engine for everything else.
  const real = join(bin, "githost-engine.real");
  copyFileSync(join(engine.target, "release", "githost-engine"), real);
  const expected = execFileSync(
    join(rest.target, "release", "githost-engine"),
    ["--source-hash"],
    { encoding: "utf8" },
  ).trim();
  writeFileSync(
    join(bin, "githost-engine"),
    `#!/bin/sh\nif [ "$1" = --source-hash ]; then echo ${expected}; exit 0; fi\nexec "${real}" "$@"\n`,
    { mode: 0o755 },
  );
  copyFileSync(
    join(rest.target, "release", "githost-runner"),
    join(bin, "githost-runner"),
  );
  cpSync(
    join(rest.dir, "apps/web/.cloudflare/output"),
    join(bin, "web/.cloudflare/output"),
    {
      recursive: true,
    },
  );
  return bin;
}

/** One pairing: the tests/api of `tests` (its own gateway) against `bin`. → whether it passed. */
function pairing(what: string, tests: string, bin: string): boolean {
  log(`${what}: tests/api --shard ${shard}`);
  const r = spawnSync(node, ["tests/api/run.ts", "--serve", "--shard", shard], {
    cwd: tests,
    stdio: "inherit",
    env: { ...process.env, GITHOST_PREBUILT: bin },
  });
  log(`${what}: ${r.status === 0 ? "passed" : "FAILED"}`);
  return r.status === 0;
}

let ok = false;
try {
  log(`this checkout against ${otherRef} (${sha.slice(0, 9)})`);
  run(node, ["scripts/build.ts"], root);
  mkdirSync(other);
  run(
    "sh",
    ["-c", 'git archive --format=tar "$1" | tar -x -C "$2"', "sh", sha, other],
    root,
  );
  run("pnpm", ["install", "--frozen-lockfile", "--offline"], other, {
    GITHOST_SKIP_PREBUILD: "1",
  });
  run(node, ["scripts/build.ts"], other, { CARGO_TARGET_DIR: otherTarget });

  const head = { dir: root, target: headTarget };
  const old = { dir: other, target: otherTarget };
  const newGateway = pairing(
    `gateway here, engine at ${sha.slice(0, 9)}`,
    root,
    prebuilt("new-gateway", old, head),
  );
  const oldGateway = pairing(
    `gateway at ${sha.slice(0, 9)}, engine here`,
    other,
    prebuilt("old-gateway", head, old),
  );
  ok = newGateway && oldGateway;
} catch (e) {
  log(`error: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  if (values.keep) log(`kept ${scratch}`);
  else rmSync(scratch, { recursive: true, force: true });
}
log(ok ? "the contract holds both ways" : "the contract is broken");
process.exit(ok ? 0 : 1);
