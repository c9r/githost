// The split system built once into a directory of its own, for serves that build nothing:
//
//   node scripts/prebuild.ts <dir>
//   GITHOST_PREBUILT=<dir> pnpm serve:system
//
// <dir> gets githost-engine and githost-job-runner, and apps/<worker>/.cloudflare/output for every
// Worker the system runs. They are copies, so serves started from them don't queue on the
// checkout's build lock, and a later build in the checkout (unit's `astro build`, tests/serve's
// cold engine) changes nothing under them. scripts/gate.ts builds here once for all its suites.
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WORKERS } from "../config/workers.ts";
import { all, buildNative, buildWasm, lock, stopBuilds } from "./build.ts";
import { buildSystem, systemRoles } from "./system.ts";

const ROOT = join(import.meta.dirname, "..");
const BINARIES = ["githost-engine", "githost-job-runner"] as const;

/** Where each system Worker's Build Output is, under the checkout or a prebuilt directory. */
const outputs = (): string[] =>
  systemRoles().map((role) => {
    const w = WORKERS.find((x) => x.role === role);
    if (w === undefined) throw new Error(`no Worker ${role}`);
    return join(w.dir, ".cloudflare/output");
  });

/** What `dir` lacks of a prebuilt system, by path; empty when a serve can start from it. */
export function missingFrom(dir: string): string[] {
  return [...BINARIES, ...outputs()]
    .map((p) => join(dir, p))
    .filter((p) => !existsSync(p));
}

/**
 * Copy every system Worker's Build Output from the checkout into `dir`. Call it holding the
 * checkout's build lock, so the copy is one build's whole output, never two builds' halves.
 */
export function copyOutputs(dir: string): void {
  for (const p of outputs()) {
    rmSync(join(dir, p), { recursive: true, force: true });
    cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  }
}

/** Build the system under the checkout's build lock, and copy it into `dir`. */
export async function prebuildSystem(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const unlock = await lock();
  try {
    // wasm first: the Workers bundle it.
    await buildWasm();
    await all([
      buildNative({
        onBinary: (name, path) => {
          copyFileSync(path, join(dir, name));
        },
      }),
      Promise.resolve().then(() => {
        buildSystem();
      }),
    ]);
    copyOutputs(dir);
  } finally {
    unlock();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (dir === undefined || dir === "") {
    console.error("usage: node scripts/prebuild.ts <dir>");
    process.exit(2);
  }
  process.on("SIGINT", () => {
    stopBuilds();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    stopBuilds();
    process.exit(143);
  });
  await prebuildSystem(resolve(dir));
}
