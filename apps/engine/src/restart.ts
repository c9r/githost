// The Engine DO's memory restart and the jobs it would end (engine-domain.ts `restart`): kept
// apart from engine-size.ts, which needs the Workers runtime, so node's tests can reach it.

import { JOB_DEADLINE_MS } from "./engine.ts";

/**
 * When a memory restart (restartAfter) wanted while jobs run goes: when they end, or once the
 * oldest has run JOB_DEADLINE_MS, past which repo has refused it anyway. A job runs as a call in
 * flight, and the stop's STOP_WAIT_MS would end it, its work lost and done again (rev-engine's
 * E2). → the time to stop at regardless, or undefined to stop now (no job, or one past it).
 */
export function restartAt(
  jobsStarted: Iterable<number>,
  now: number,
): number | undefined {
  let oldest: number | undefined;
  for (const t of jobsStarted) oldest = Math.min(oldest ?? t, t);
  if (oldest === undefined) return undefined;
  const at = oldest + JOB_DEADLINE_MS;
  return at > now ? at : undefined;
}

/**
 * What a stop waits after each ask of the engine's `/busy` while it still serves a request: as many
 * asks as waits, about a minute in all (engine-domain.ts STOP_WAIT_MS), so a stop costs a fixed
 * number of subrequests however long the streams it waits for run.
 */
export const BUSY_WAITS_MS: readonly number[] = [
  250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 28_250,
];

/**
 * Wait until the engine process serves no request, by its own count (`busy`: the number, or
 * undefined where it can't say, as an engine from before `/busy`), asking at most once a wait.
 * Why the process's count and not the object's: a deploy resets the Engine DO while the old instance
 * still streams pushes and clones through the same Container, and the new one starts with no calls
 * of its own, so it would take the Container for idle and destroy it under them. → whether it was
 * idle when asked (false: it couldn't say, or still served after the last wait).
 */
export async function drained(
  busy: () => Promise<number | undefined>,
  waitsMs: readonly number[],
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => setTimeout(r, ms)),
): Promise<boolean> {
  for (const wait of waitsMs) {
    let n: number | undefined;
    try {
      n = await busy();
    } catch {
      // Not answering: nothing there to wait for.
      return false;
    }
    if (n === undefined) return false;
    if (n === 0) return true;
    await sleep(wait);
  }
  return false;
}

/**
 * How long a Container on an engine image a deploy replaced keeps serving while it's never idle,
 * before it's drained as an outgrown one is (BUSY_WAITS_MS, new calls waiting).
 */
export const STALE_CEILING_MS = 15 * 60_000;

/**
 * What a call's start does with a Container running an engine image a deploy replaced, `since`
 * this object saw it: stop it now when nothing runs on it (`quiet`: no call of this object's, no
 * job, and the engine's own count of requests 0 or unknown), drain it (the memory restart's way,
 * held for jobs) once STALE_CEILING_MS has passed, else leave it serving. The old image can serve
 * on, so nothing forces the stop: a busy repository's calls keep going to it rather than wait
 * while the streams the deploy's reset left on it run out, and a long one (a cold whole clone, for
 * minutes) isn't cut at BUSY_WAITS_MS' minute.
 */
export function staleStop(
  since: number,
  now: number,
  quiet: boolean,
): "now" | "drain" | "serve" {
  if (quiet) return "now";
  if (now - since >= STALE_CEILING_MS) return "drain";
  return "serve";
}
