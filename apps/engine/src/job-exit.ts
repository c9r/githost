// What a CI job says when its Container ends under it (job-domain.ts `watch`): apart from the Durable
// Object so a test can read it.
import type * as Plan from "./plan.ts";

/**
 * Why a job's Container ended, from its exit: what a person can act on, and the code itself, so a
 * pattern shows across jobs. 137 is SIGKILL, which is what the kernel's out-of-memory killer and a
 * forced stop both send; 143 is SIGTERM, a stop asked of it. A job on the largest size, `size`, isn't
 * told to ask for it.
 */
function exitWhy(
  code: number | undefined,
  message: string | undefined,
  size: Plan.Instance,
): string {
  const head = "The job's machine stopped before the job ended";
  const said =
    code === 137
      ? "it was killed (exit 137, SIGKILL): most often out of memory. " +
        (size === "standard-4"
          ? "It had 12 GiB, the most a job can have"
          : "runs-on: [githost, standard-4] gives a job 12 GiB, the most there is")
      : code === 143
        ? "it was asked to stop (exit 143, SIGTERM)"
        : code === 0
          ? "its runner exited without reporting the job's end (exit 0)"
          : code !== undefined
            ? "its runner exited " + String(code)
            : "it ended (" + (message ?? "no reason given") + ")";
  return head + ": " + said + ". Re-run it to try again.";
}

/**
 * The report that ends a job whose Container ended under it: failed, with the cause a job that went
 * silent has (the same thing, known at once) and why, which repo puts on its check run. It says nothing
 * of the steps: repo ends the one that was running.
 */
function lostReport(why: string, now: number): Record<string, unknown> {
  return {
    status: "completed",
    conclusion: "failure",
    cause: "machine-lost",
    completedAt: now,
    annotations: [
      {
        path: ".github",
        startLine: 1,
        endLine: 1,
        level: "failure",
        title: "The job's machine stopped",
        message: why,
      },
    ],
  };
}

/**
 * What githost's answer to the lost report means. A job's own runner exits as soon as it has reported
 * the job's end, often before repo's stop reaches the job's object, so the Container's end is often
 * no loss at all: repo refuses the report (403, "isn't running") because the job is already over, with
 * the conclusion its runner gave it. Only a report githost took is a job that lost its machine.
 */
function lostHeard(status: number, text: string): "said" | "over" | "unsaid" {
  if (status >= 200 && status < 300) return "said";
  return status === 403 && text.includes("isn't running") ? "over" : "unsaid";
}

export { exitWhy, lostHeard, lostReport };
