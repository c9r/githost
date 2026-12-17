// What a CI job says when its Container ends under it (job-domain.ts `watch`): apart from the Durable
// Object so a test can read it.

/**
 * Why a job's Container ended, from its exit: what a person can act on, and the code itself, so a
 * pattern shows across jobs. 137 is SIGKILL, which is what the kernel's out-of-memory killer and a
 * forced stop both send; 143 is SIGTERM, a stop asked of it.
 */
function exitWhy(
  code: number | undefined,
  message: string | undefined,
): string {
  const head = "The job's machine stopped before the job ended";
  const said =
    code === 137
      ? "it was killed (exit 137, SIGKILL): most often out of memory. A larger machine (runs-on: [githost, standard-4]) may hold it"
      : code === 143
        ? "it was asked to stop (exit 143, SIGTERM)"
        : code === 0
          ? "its runner exited without reporting the job's end (exit 0)"
          : code !== undefined
            ? "its runner exited " + String(code)
            : "it ended (" + (message ?? "no reason given") + ")";
  return head + ": " + said + ". Re-run it to try again.";
}

/** The report that ends a job whose Container ended under it: failed, with why on the job (repo's own form for a lost job). */
function lostReport(why: string, now: number): Record<string, unknown> {
  return {
    status: "completed",
    conclusion: "failure",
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

export { exitWhy, lostReport };
