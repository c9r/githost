// Turns on a shared machine: a few heavy runs at once (a gate's suites and build, a serve), the rest
// waiting in the order they asked, so that many agents' gates and serves queue instead of thrashing.
//
// The program runs ~30 agents on one 10-core machine. Unqueued, their gates and serves held the load
// near 400 (2026-12-17), and every test that waits on a clock failed for everyone: a serve not ready
// in 10 minutes, a scrub over its 200 ms, an upload past its 5 s stall. Queued, each run gets a share
// of the cores and finishes in about the time it takes alone.
//
// - Where: the folder GITHOST_TURNS_DIR names ("off": no turns), else `turns` beside the shared
//   binary cache (GITHOST_BIN_CACHE, which the program sets for every agent). Neither set, as on a
//   developer's own machine or a CI runner that has the machine to itself: no turns, nothing waits.
// - The format is the program's turn.ts's (projects/platform/tools/turn.ts on the program
//   repository), so the two share one queue: a file per ask, named `1-<when asked>-<who>-<pid>`
//   (`0-` goes first), renamed `r-…` once it runs, and touched every BEAT while its owner lives. One
//   not touched for STALE is an owner that died and no longer counts; nothing is released by hand.
// - How many run at once: the number in `turns-at-once` beside the folder, else DEFAULT_AT_ONCE.
// - Held is inherited: whatever runs inside a turn (a gate suite's serves, a serve's builds) has
//   GITHOST_TURN_HELD in its environment and takes none, so a run never waits on itself. Serves a
//   suite starts outside a gate share one turn by their parent process (`group`), so a suite with
//   two serves at once (tests/api's limits and plans hosts) can't hold one turn and wait for another.
// - Each turn gets its share of the cores (`shareEnv`): vitest, cargo and Rust's tests otherwise
//   start a worker per core each, and four turns ask for four machines.
// Node built-ins only.
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";

export const BEAT = 5_000;
export const STALE = 90_000;
/** A dead owner's file is removed after this (turn.ts keeps it that long, for its owner's next ask). */
const KEPT = 3_600_000;
export const DEFAULT_AT_ONCE = 4;
/** Set for everything that runs inside a turn. */
export const HELD = "GITHOST_TURN_HELD";

/** The turns folder, or undefined: no turns here. */
export function turnsDir(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const set = env.GITHOST_TURNS_DIR?.trim() ?? "";
  if (set.toLowerCase() === "off") return undefined;
  if (set !== "") return set;
  const bin = env.GITHOST_BIN_CACHE?.trim() ?? "";
  if (bin === "" || !bin.includes("/")) return undefined;
  return join(dirname(bin), "turns");
}

/** How many run at once: `turns-at-once` beside the folder, else DEFAULT_AT_ONCE. */
export function atOnce(dir: string): number {
  try {
    const n = Number(
      readFileSync(join(dirname(dir), "turns-at-once"), "utf8").trim(),
    );
    return Number.isInteger(n) && n >= 1 ? n : DEFAULT_AT_ONCE;
  } catch {
    return DEFAULT_AT_ONCE;
  }
}

/** The environment a turn's run gets: its share of the cores, unless the caller said otherwise. */
export function shareEnv(
  n: number,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const share = String(Math.max(2, Math.floor(availableParallelism() / n)));
  const out: Record<string, string> = { [HELD]: "1" };
  for (const k of [
    "VITEST_MAX_WORKERS",
    "CARGO_BUILD_JOBS",
    "RUST_TEST_THREADS",
  ])
    out[k] = env[k] ?? share;
  return out;
}

const isRunning = (name: string): boolean => name.startsWith("r-");

/** The live turns, waiting first (in the order they asked), then running; dead owners' files removed. */
export function live(dir: string, now = Date.now()): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!/^[01r]-/.test(name)) continue;
    const path = join(dir, name);
    const touched = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (touched === undefined) continue;
    const silent = now - touched;
    if (silent > KEPT) rmSync(path, { force: true });
    else if (silent <= STALE) out.push(name);
  }
  return out;
}

/** The group a running turn's file names, if any (turn.ts's files are empty: none). */
function groupOf(dir: string, name: string): string | undefined {
  try {
    const v = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
      group?: unknown;
    };
    return typeof v.group === "string" ? v.group : undefined;
  } catch {
    return undefined;
  }
}

/** The agent a turn's file names: turn.ts's `<when>Z-<agent>-<pid>`, or this module's `<when>Z-<agent>.<what>-<pid>`. */
export function agentOf(name: string): string | undefined {
  return /^[01r]-[^Z]+Z-([^.]+?)(?:\..*)?-\d+$/.exec(name)?.[1];
}

/** Whether a running turn's file is turn.ts's: it writes none of this module's JSON in it. */
function isTurnTs(dir: string, name: string): boolean {
  try {
    return readFileSync(join(dir, name), "utf8").trim() === "";
  } catch {
    return false;
  }
}

/**
 * Whether this process runs inside a turn turn.ts gave this agent, though no GITHOST_TURN_HELD says
 * so: a turn.ts from before it set that (any clone of the program repo not yet past it) gives its
 * child only its share of the cores, the same number in all three of VITEST_MAX_WORKERS,
 * CARGO_BUILD_JOBS and RUST_TEST_THREADS, and holds a running turn under the agent's name. Asking
 * again inside it waits on itself for ever (`turn.ts -- node tests/web/run.ts --serve`, 2026-12-17:
 * the serve queued behind the turn its own command held). Processes can't be traced to their
 * ancestors here (the sandbox refuses ps and sysctl), so this is read from what turn.ts leaves.
 */
function insideTurnTs(
  dir: string,
  agent: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const share = env.VITEST_MAX_WORKERS ?? "";
  if (
    share === "" ||
    env.CARGO_BUILD_JOBS !== share ||
    env.RUST_TEST_THREADS !== share
  )
    return false;
  return live(dir)
    .filter(isRunning)
    .some((name) => agentOf(name) === agent && isTurnTs(dir, name));
}

/** A turn taken: the environment to run in, and how to give it back. */
export interface Turn {
  env: Record<string, string>;
  release: () => void;
}

/** Turns this process holds or waits for, removed however it exits. */
const mine = new Set<string>();
/** Asks this process has made, so two in one moment have names of their own. */
let asks = 0;
let exitHooked = false;
function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", () => {
    for (const p of mine) rmSync(p, { force: true });
  });
}

/**
 * Wait for a turn, then hold it until `release` (or this process exits). No turns here, or a turn
 * already held around this process: at once, with nothing to give back. `say` hears the wait.
 */
export async function takeTurn({
  who = asker(),
  what,
  group,
  say,
  env = process.env,
}: {
  /** The agent who asks (asker()). */
  who?: string;
  /** What runs, as the queue shows it. */
  what: string;
  /** Asks of one group share a turn: one of them running lets the others run beside it. */
  group?: string | undefined;
  say: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}): Promise<Turn> {
  const dir = turnsDir(env);
  if (dir === undefined || (env[HELD] ?? "") !== "")
    return { env: {}, release: () => {} };
  mkdirSync(dir, { recursive: true });
  const agent = who.replace(/[^A-Za-z0-9_-]/g, "-");
  if (insideTurnTs(dir, agent, env))
    return { env: { [HELD]: "1" }, release: () => {} };
  const n = atOnce(dir);
  /** Whether another of this group runs now, so this one runs beside it. */
  const ridesAlong = (): boolean =>
    group !== undefined &&
    live(dir)
      .filter(isRunning)
      .some((name) => groupOf(dir, name) === group);
  if (ridesAlong()) return { env: shareEnv(n, env), release: () => {} };
  const when = new Date().toISOString().replace(/[:.]/g, "-");
  const label = what.replace(/[^A-Za-z0-9_-]/g, "-");
  const name = `1-${when}-${agent}.${label}.${String(++asks)}-${String(process.pid)}`;
  let path = join(dir, name);
  writeFileSync(path, JSON.stringify({ group }));
  mine.add(path);
  hookExit();
  const beat = setInterval(() => {
    // Written again if it was cleared while this process was held up past STALE.
    try {
      utimesSync(path, new Date(), new Date());
    } catch {
      writeFileSync(path, JSON.stringify({ group }));
    }
  }, BEAT);
  beat.unref();
  const asked = Date.now();
  // Those who asked in the same moment have their files down by then, so the order is settled.
  await new Promise((r) => setTimeout(r, 1_500));
  for (let said = -1, saidAt = 0; ;) {
    const names = live(dir);
    const ahead = names.indexOf(name);
    if (ahead >= 0 && names.filter(isRunning).length + ahead < atOnce(dir))
      break;
    if (ridesAlong()) {
      clearInterval(beat);
      rmSync(path, { force: true });
      mine.delete(path);
      return { env: shareEnv(n, env), release: () => {} };
    }
    if (ahead !== said || Date.now() - saidAt > 60_000) {
      say(
        `waiting for a turn on this machine: number ${String(ahead + 1)} in line, ${String(names.filter(isRunning).length)} running (${dir})`,
      );
      said = ahead;
      saidAt = Date.now();
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  const running = join(dir, `r-${name.slice(2)}`);
  renameSync(path, running);
  mine.delete(path);
  mine.add(running);
  path = running;
  const waited = Math.round((Date.now() - asked) / 1000);
  if (waited > 3) say(`a turn on this machine, after ${String(waited)} s`);
  return {
    env: shareEnv(n, env),
    release: () => {
      clearInterval(beat);
      rmSync(path, { force: true });
      mine.delete(path);
    },
  };
}

/** Who this process runs for: the agent whose folder it's in, else the user. */
export function asker(): string {
  return (
    /\/agents\/([^/]+)\//.exec(process.cwd() + "/")?.[1] ??
    process.env.USER ??
    "someone"
  );
}
