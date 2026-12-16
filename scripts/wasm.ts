// The wasm modules the Workers load, built from crates/wire, crates/commit and crates/workflow for
// wasm32-unknown-unknown and staged at apps/<app>/build/<file>; and their place in the bin cache
// (scripts/bin-cache.ts), keyed by each crate's source hash like the native binaries.
//
// The staged copies are build output, so a disk cleanup removes them. The cache keeps the modules
// themselves, so restaging is a copy: `pnpm install` (build.ts --prebuild), `pnpm build` and a test
// config that finds its module missing (restageWasm) all copy from it, and only a source change
// compiles.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  binCacheDir,
  type CacheOptions,
  lookup,
  openCache,
  toolchainId,
} from "./bin-cache.ts";
import { sourceHash } from "./source-hash.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Each module as cargo names its output, and the crate (source-hash name) it's built from. */
const CRATES: Readonly<Record<string, string>> = {
  "githost_wire.wasm": "githost-wire",
  "githost_commit.wasm": "githost-commit",
  "githost_workflow.wasm": "githost-workflow",
};

/** The modules, by cargo's output name. */
export const WASM_FILES: readonly string[] = Object.keys(CRATES);

/** Where each module is staged: [cargo's output name, the staged file, the app]. */
const STAGED: readonly (readonly [built: string, file: string, app: string])[] =
  [
    // The gateway's protocol and pack reads.
    ["githost_wire.wasm", "wire.wasm", "gateway"],
    // The git Worker's protocol (apps/git/src/wire/wire.ts).
    ["githost_wire.wasm", "wire.wasm", "git"],
    // (The engine Worker's concat hashes natively, apps/engine/src/service.ts, with no wasm.)
    // The gateway's server-side commits (apps/gateway/src/commitwasm.ts).
    ["githost_commit.wasm", "commit.wasm", "gateway"],
    // repo's RepoDomain makes the commits now (apps/repo/src/commits/commit-wasm.ts).
    ["githost_commit.wasm", "commit.wasm", "repo"],
    // The engine Worker plans workflow runs (apps/engine/src/plan).
    ["githost_workflow.wasm", "workflow.wasm", "engine"],
  ];

/**
 * The bin cache's keys for the modules: each crate's source hash, and the toolchain that builds
 * it for wasm32 (rustc's own id, so a toolchain change misses).
 */
export function wasmCache(
  dir: string,
  log: (s: string) => void,
): Pick<CacheOptions, "dir" | "names" | "hash" | "toolchain" | "log"> {
  return {
    dir,
    names: [...WASM_FILES],
    hash: (name) => sourceHash(CRATES[name] ?? name),
    toolchain: `wasm32-${toolchainId()}`,
    log,
  };
}

/** Stage each module from `paths` (by cargo's output name), copying only what changed. */
export function stageWasm(paths: Readonly<Record<string, string>>): void {
  for (const [built, file, app] of STAGED) {
    const from = paths[built];
    if (from === undefined) throw new Error(`wasm: no path for ${built}`);
    const staged = join(root, "apps", app, "build", file);
    mkdirSync(dirname(staged), { recursive: true });
    // Only on change, so the staged file's mtime means something to whatever watches it.
    if (!existsSync(staged) || !readFileSync(staged).equals(readFileSync(from)))
      copyFileSync(from, staged);
  }
}

/**
 * The modules restaged from the bin cache, when it holds this checkout's sources: true when they
 * were, false when the cache is off or misses (then `pnpm build` compiles them, once for every
 * checkout). Never cargo.
 */
export function restageWasm(log: (s: string) => void): boolean {
  const cache = binCacheDir();
  if (cache.dir === undefined) return false;
  const opened = openCache(cache.dir);
  if ("why" in opened) return false;
  const paths = lookup(wasmCache(opened.dir, log));
  if (paths === null) return false;
  stageWasm(paths);
  log("wasm from the bin cache");
  return true;
}
