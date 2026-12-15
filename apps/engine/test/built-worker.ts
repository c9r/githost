// The engine Worker as `cf build` makes it, built and read under a lock: node --test runs the test
// files at once, and two builds into the same output let one read it while the other rewrote it
// ("no Worker config found at …/worker.config.json"), cancelling a whole file's tests. The lock is a
// directory (mkdir is atomic) holding its builder's pid, so one left by a killed run is taken over.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { buildWasm } from "../../../scripts/build.ts";

type Built = Awaited<ReturnType<typeof readBuildOutput>>["workers"]["default"];

/** An fs or process error's code. */
const codeOf = (e: unknown): unknown =>
  typeof e === "object" && e !== null ? Reflect.get(e, "code") : undefined;

/** Whether process `pid` is running. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return codeOf(e) === "EPERM";
  }
}

/** Take the lock at `lock`, waiting while a live builder holds it. */
async function take(lock: string): Promise<void> {
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(process.pid));
      return;
    } catch (e) {
      if (codeOf(e) !== "EEXIST") throw e;
    }
    let holder = Number.NaN;
    try {
      holder = Number(readFileSync(join(lock, "pid"), "utf8"));
    } catch {
      // Made, its pid not written yet: its maker is alive.
    }
    if (Number.isInteger(holder) && !alive(holder))
      rmSync(lock, { recursive: true, force: true });
    else await new Promise((r) => setTimeout(r, 100));
  }
}

/** Build the engine Worker in `dir` (its wasm, then `cf build`) and read it, under the lock. */
export async function builtWorker(dir: string): Promise<Built> {
  const out = join(dir, ".cloudflare");
  mkdirSync(out, { recursive: true });
  const lock = join(out, "test-build.lock");
  await take(lock);
  try {
    await buildWasm();
    execFileSync("npx", ["cf", "build", "--quiet", "--mode", "local"], {
      cwd: dir,
      stdio: "pipe",
    });
    return (await readBuildOutput(dir)).workers.default;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
