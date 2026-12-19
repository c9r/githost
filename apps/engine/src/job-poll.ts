// A Container job's life in EngineDomain (rev-engine's E2): recorded in the Domain's storage when
// repo starts it, launched on the engine (main.rs `x-githost-job`, jobs.rs), and collected by short
// polls from the Domain's alarm until it ends, is lost, or passes repo's deadline; then reported on
// githost-pack-jobs and forgotten. A held call would carry the job only while the Domain stays in
// memory, at most 15 minutes for one pending call, and an eviction lost its report; the alarm
// survives an eviction, and each poll is a short call. Kept apart from engine-domain.ts, which needs
// the Workers runtime, so node's tests can reach it.

import { JOB_DEADLINE_MS, type Job, type RootsRead } from "./engine.ts";

/** A job EngineDomain is running for repo: the storage key's value, `job:<job id>`. */
export interface JobRecord {
  readonly jobId: string;
  /** The repository's storage key (the grant's repo): the report's and the engine's route's. */
  readonly repo: string;
  readonly kind: Job["kind"];
  readonly startedAt: number;
  /**
   * When repo refuses it unreported (engine.ts `jobDeadlineMs`, from its Sizing): absent on a record
   * stored before it was kept, whose deadline was JOB_DEADLINE_MS from its start (deadlineOf).
   */
  readonly deadline?: number | undefined;
  /** The engine answered its start (202): polls may collect it. */
  readonly launched: boolean;
  readonly polls: number;
  /** When the alarm next looks at it. */
  readonly due: number;
  /** A reclaim job's roots as given to the engine: its report says so (PackJobReport's `roots`). */
  readonly roots?: RootsRead | undefined;
  /** A host the job's key door answers for (a mirror's), closed when it ends. */
  readonly door?: { readonly host: string; readonly repoId: number };
}

/** When job `record` is past its deadline: repo has refused it, and the engine gives it up. */
export function deadlineOf(record: JobRecord): number {
  return record.deadline ?? record.startedAt + JOB_DEADLINE_MS;
}

/** The storage key of job `id`. */
export const jobKey = (id: string): string => `job:${id}`;

/**
 * Why job `id`'s body was cut short, when its roots failed their check (engine-domain.ts withRoots):
 * the engine, which may have taken the job already, says only that its body ended. Not under `job:`,
 * so it's never read as a job.
 */
export const jobFaultKey = (id: string): string => `job-fault:${id}`;

/** A launch not answered by then (a start lost with an eviction) is reported as not started. */
export const LAUNCH_MS = 5 * 60_000;

/** The first poll's wait; each next one waits twice as long, up to POLL_MAX_MS. */
const POLL_FIRST_MS = 1_000;
const POLL_MAX_MS = 30_000;

/**
 * How long after its `polls`th poll a job is polled again: 1 s, doubling, at most 30 s and at most
 * half the Container's idle timeout, so the polls keep a Container running a job from sleeping.
 */
export function pollDelay(polls: number, idleMs: number): number {
  const grown = POLL_FIRST_MS * 2 ** Math.min(polls, 16);
  return Math.max(POLL_FIRST_MS, Math.min(grown, POLL_MAX_MS, idleMs / 2));
}
