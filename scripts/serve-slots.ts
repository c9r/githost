// A machine-wide cap on the serves tests start (program projects/platform/issues/serve-slots-machine-wide.md).
//
// Every agent's gates and suites start serves on one machine: each is a wrangler, a workerd, an
// engine and a runner, with their CPU and memory. The cap is a backstop against so many at once that
// the machine thrashes; it is not what kept ports free (that was a leak, fixed in scripts/front.ts).
// A suite takes a slot before its first serve and holds it until it exits: at most
// GITHOST_SERVE_SLOTS (default DEFAULT_SLOTS) suites serve at once, machine-wide.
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
// - A slot is never empty: a taker prepares it whole (a folder with its beat, naming the taker by a
//   token) and renames it into place, which fails while the slot is there. A takeover moves the
//   stale slot to a name of its own and looks again at what it moved: if that is fresh (another
//   waiter took the slot over between this one's look and its move), it puts it back. A holder
//   touches and, on exit, removes its slot only while the slot's beat names it, so one taken over
//   from it (it stalled past STALE_MS) is left to its new holder.
// - Waiting is logged, and comes before the suite starts its serve, so a serve's own start-up
//   timeouts never include it.
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { binCacheDir } from "./bin-cache.ts";

// 6 (2026-12-13): 4 kept short suites (test:web) waiting 20+ minutes behind full test:api runs
// that hold a slot for 30-45; 8 kept every slot full and the machine's load at 260+ on 10 cores
// (60-160 at 4). Measurements: program projects/platform/issues/serve-slots-machine-wide.md.
// 12 (2026-12-14): the ports reason was a leak, since fixed, and gates now run only what a change
// reaches. Past the cores a slot only queues: a short suite waited an hour behind suites holding
// slots for 80 minutes, while sharing the CPU would have let it finish. Load slows suites, and the
// tests that fail under it wait on clocks (ci-test-times-out-under-load). 12 serves fit in memory
// (64 GB) with room; the cap stays as a backstop against a burst.
export const DEFAULT_SLOTS = 12;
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

/** A slot's age: its heartbeat's, else (a slot an older version took, before its beat) the directory's. */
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

/** A slot taken: where it is, and the token its beat names its holder by. */
export interface Slot {
  path: string;
  token: string;
}

/** Whether `slot`'s beat names `token`: the slot is still that holder's. */
export function holds(slot: string, token: string): boolean {
  try {
    const beat = JSON.parse(readFileSync(join(slot, "beat"), "utf8")) as {
      token?: unknown;
    };
    return beat.token === token;
  } catch {
    return false;
  }
}

/**
 * Move a slot judged stale out of the way, under a name of this taker's own. If what moved is fresh
 * after all (another waiter took the slot over since it was judged), put it back and say false.
 */
export function moveStale(slot: string, token: string, now: number): boolean {
  const aside = `${slot}.stale-${token}`;
  try {
    renameSync(slot, aside);
  } catch {
    return false; // Moved already, by another waiter.
  }
  if (age(aside, now) <= STALE_MS) {
    try {
      renameSync(aside, slot);
    } catch {
      // A third taker has the slot already. The holder moved aside lost it: its beat no longer
      // names a slot, so its heartbeat and release touch nothing, and the cap is one over until
      // it exits.
      rmSync(aside, { recursive: true, force: true });
    }
    return false;
  }
  rmSync(aside, { recursive: true, force: true });
  return true;
}

/** Try each slot once: the one taken, or undefined when all are held. Stale ones are taken over. */
export function tryTake(
  dir: string,
  n: number,
  now = Date.now(),
): Slot | undefined {
  mkdirSync(dir, { recursive: true });
  const token = `${process.pid}-${now}-${randomBytes(6).toString("hex")}`;
  const ready = join(dir, `.new-${token}`);
  mkdirSync(ready);
  writeFileSync(
    join(ready, "beat"),
    JSON.stringify({
      token,
      pid: process.pid,
      host: hostname(),
      at: now,
      cwd: process.cwd(),
    }),
  );
  for (let i = 0; i < n; i++) {
    const slot = join(dir, `slot-${i}`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        renameSync(ready, slot); // Fails while the slot is there: it is never empty.
        return { path: slot, token };
      } catch {
        if (attempt > 0 || age(slot, now) <= STALE_MS) break;
        if (!moveStale(slot, token, now)) break;
      }
    }
  }
  rmSync(ready, { recursive: true, force: true });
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
      `serve slots: took ${slot.path} after ${Math.round((Date.now() - t0) / 1000)} s`,
    );
  const beat = join(slot.path, "beat");
  const timer = setInterval(() => {
    // Taken over as stale (this process stalled past STALE_MS): it is another's now.
    if (!holds(slot.path, slot.token)) return;
    const t = new Date();
    try {
      utimesSync(beat, t, t);
    } catch {
      // Taken over between the look and the touch.
    }
  }, HEARTBEAT_MS);
  timer.unref();
  const release = () => releaseSlot(slot);
  process.once("exit", release);
}

/** Free a slot, if it is still this holder's. */
export function releaseSlot(slot: Slot): void {
  if (holds(slot.path, slot.token))
    rmSync(slot.path, { recursive: true, force: true });
}
