// A machine's idle timeout, as githost sets it (MECHANISMS §8, program projects/product/liveness.md): one
// value per codespace from one rule, carried on each job that begins or resumes work on it, and decided
// on the machine by githostd from that value (the machine reports transitions only).
//
// The rule: a machine shuts down when idle only if everything that reaches it can start it again in
// time. What githost hears (a delivery, a mention, the machine page, `gh codespace ssh`) starts it by the
// one start path, so for those githostd's own default stands. A client githost can't hear can't start
// it: an agent under Remote Control is talked to from the Claude app, and a shut-down machine would
// leave that conversation talking to nothing. So while such a client is enabled the machine never shuts
// down for idleness (0), GitHub's codespace field with the value "while that's enabled".
//
// Set where a job is handed to its runner (jobs-ops.ts handed), not where it's queued, so every way a job is queued (a
// start, a renew, a resume, a wake from a delivery, a cut container's wake) gets the same rule, and a
// change of the client (Remote Control turned on or off) reaches a running machine with its next job.
import type * as RunnerQueue from "../runner-queue.ts";

/** The job kinds that begin or resume work on a machine: what githostd reads the timeout from. */
const CARRIES: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "start",
  "fresh",
  "resume",
  "wake",
]);

/**
 * The idle timeout a job carries, in minutes: 0 (never idle-shut) while a client githost can't hear is
 * enabled for its agent; undefined, githostd's own default, otherwise and for kinds that carry none.
 */
function idleTimeoutOf(spec: RunnerQueue.JobSpec): number | undefined {
  if (!CARRIES.has(spec.kind)) return undefined;
  return spec.agent.remote_control === true ? 0 : undefined;
}

export { idleTimeoutOf };
