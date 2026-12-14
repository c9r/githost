// A machine-wide cap on the serves tests start (program projects/platform/issues/serve-slots-machine-wide.md).
//
// Every agent's gates and suites start serves on one machine: each is a wrangler, a workerd, an
// engine and a runner, with their ports and CPU. Started independently, enough of them at once ran
// the machine out of loopback ports and failed runs whose code was fine. So a suite takes a slot
// before its first serve and holds it until it exits: at most GITHOST_SERVE_SLOTS (default
// DEFAULT_SLOTS) suites serve at once, machine-wide.
//
// - Per suite, not per serve: a suite that starts a second serve while its first runs (api's
//   limits and plans hosts) holds one slot for both, so it can never wait on itself.
// - Only tests take slots. `pnpm acceptance:serve` (scripts/serve.ts) never does, so the owner's
//   battery never waits on agents.
// - The slots live beside the binary cache (scripts/bin-cache.ts binCacheDir), the folder every
//   agent already shares: `<cache>/../serve-slots/slot-<i>`, each taken by mkdir (atomic). With
//   the cache off there is no shared folder and no cap.
// - A holder that dies frees its slot: it touches its heartbeat every HEARTBEAT_MS, and a slot
//   whose heartbeat is older than STALE_MS is taken over. Its pid can't be checked: another
//   agent's process is outside this sandbox.
// - Waiting is logged, and comes before the suite starts its serve, so a serve's own start-up
//   timeouts never include it.
import {
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { binCacheDir } from "./bin-cache.ts";

export const DEFAULT_SLOTS = 4;
export const HEARTBEAT_MS = 15_000;
export const STALE_MS = 90_000;
const POLL_MS = 2000;
const SAY_EVERY_MS = 60_000;

/** How many suites may serve at once: GITHOST_SERVE_SLOTS, a whole number ≥ 1; 0 turns the cap off. */
export function slotCount(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.GITHOST_SERVE_SLOTS;
  if (v === undefined || v.trim() === "") return DEFAULT_SLOTS;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_SLOTS;
}

/** Where the slots are: beside the binary cache, or undefined (no cap) when that's off. */
export function slotsDir(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (
    env.GITHOST_SERVE_SLOTS_DIR !== undefined &&
    env.GITHOST_SERVE_SLOTS_DIR !== ""
  )
    return env.GITHOST_SERVE_SLOTS_DIR;
  const { dir } = binCacheDir(env);
  return dir === undefined ? undefined : join(dirname(dir), "serve-slots");
}

/** A slot's age: its heartbeat's, else (just taken, nothing written yet) the directory's. */
function age(slot: string, now: number): number {
  for (const p of [join(slot, "beat"), slot]) {
    try {
      return now - statSync(p).mtimeMs;
    } catch {
      // Not there: try the next, or it was released a moment ago.
    }
  }
  return 0;
}

/** Try each slot once: the one taken, or undefined when all are held. Stale ones are taken over. */
export function tryTake(
  dir: string,
  n: number,
  now = Date.now(),
): string | undefined {
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) {
    const slot = join(dir, `slot-${i}`);
    try {
      mkdirSync(slot);
    } catch {
      if (age(slot, now) <= STALE_MS) continue;
      // Taken over by renaming it aside: of two waiters that both judged it stale, one rename
      // wins and the other finds nothing to move, so neither removes a slot the other just took.
      const aside = `${slot}.stale-${process.pid}-${now}`;
      try {
        renameSync(slot, aside);
        rmSync(aside, { recursive: true, force: true });
        mkdirSync(slot);
      } catch {
        continue; // Another waiter took it over first.
      }
    }
    writeFileSync(
      join(slot, "beat"),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        at: now,
        cwd: process.cwd(),
      }),
    );
    return slot;
  }
  return undefined;
}

/** How many slots are held now (fresh ones only), for the waiting line. */
export function held(dir: string, n: number, now = Date.now()): number {
  let c = 0;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (let i = 0; i < n; i++)
    if (
      names.includes(`slot-${i}`) &&
      age(join(dir, `slot-${i}`), now) <= STALE_MS
    )
      c++;
  return c;
}

let mine: Promise<void> | undefined;

/**
 * Hold a serve slot for the rest of this process: the first call waits for one, later calls return
 * at once (a suite's second serve shares its first's slot). Call it before spawning a serve.
 * `say` gets the waiting line, once a minute while it waits.
 */
export function serveSlot(
  say: (line: string) => void = (l) => console.log(l),
): Promise<void> {
  mine ??= take(say);
  return mine;
}

async function take(say: (line: string) => void): Promise<void> {
  const n = slotCount();
  const dir = slotsDir();
  if (n === 0 || dir === undefined) return;
  const t0 = Date.now();
  let said = 0;
  let slot = tryTake(dir, n);
  while (slot === undefined) {
    const now = Date.now();
    if (now - said >= SAY_EVERY_MS) {
      say(
        `serve slots: waiting for one of ${n} (${held(dir, n)} held machine-wide, ${dir}); waited ${Math.round((now - t0) / 1000)} s`,
      );
      said = now;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
    slot = tryTake(dir, n);
  }
  if (Date.now() - t0 > POLL_MS)
    say(
      `serve slots: took ${slot} after ${Math.round((Date.now() - t0) / 1000)} s`,
    );
  const beat = join(slot, "beat");
  const timer = setInterval(() => {
    const t = new Date();
    try {
      utimesSync(beat, t, t);
    } catch {
      // Taken over as stale (this process stalled past STALE_MS): nothing left to keep.
    }
  }, HEARTBEAT_MS);
  timer.unref();
  const release = () => rmSync(slot, { recursive: true, force: true });
  process.once("exit", release);
}
