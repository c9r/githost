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
