// Where a runner's calls about a job go, at the Repo (`/ci…`) and at RepoService (`/ci/<repoId>…`):
//
//   /dispatches/<dispatch>/jobs/<job>/…   a runner that has a whole dispatch, on its dispatch claims
//   /running/<job>/…                      a job in a machine of its own, on its report claims
//
// and, for what's its run's rather than the job's, `/dispatches/<dispatch>/…` or `/running/<job>/…`.
// A null dispatch is the second kind throughout.

/** Whose calls these are: a dispatch's runner about a job of it, or (null) the running job itself. */
interface RunnerJob {
  readonly dispatchId: string | null;
  readonly jobId: number;
}

/** The path a job's own calls are under. */
function jobBase(dispatchId: string | null, jobId: number): string {
  return dispatchId === null
    ? "/running/" + String(jobId)
    : "/dispatches/" +
        encodeURIComponent(dispatchId) +
        "/jobs/" +
        String(jobId);
}

/** Whose run a call is about: a dispatch's (any run it registered), or the running job's own. */
type RunnerOf = { readonly dispatchId: string } | { readonly jobId: number };

/** The path the calls about a run are under. */
function runnerBase(of: RunnerOf): string {
  return "jobId" in of
    ? "/running/" + String(of.jobId)
    : "/dispatches/" + encodeURIComponent(of.dispatchId);
}

/** A runner's call at RepoService, taken apart. */
interface RunnerPath extends RunnerJob {
  readonly repoId: number;
  /** What follows the job, with its leading `/`; empty for none. */
  readonly rest: string;
}

const ID = "([1-9]\\d{0,15})";
const JOB = new RegExp(
  "^/" + ID + "/(?:running|dispatches/([^/]+)/jobs)/" + ID + "((?:/[^/]+)*)$",
);

/** `/<repoId>/running/<job>…` or `/<repoId>/dispatches/<dispatch>/jobs/<job>…`; undefined for another path. */
function runnerPath(path: string): RunnerPath | undefined {
  const m = JOB.exec(path);
  if (m === null) return undefined;
  let dispatchId: string | null = null;
  try {
    if (m[2] !== undefined) dispatchId = decodeURIComponent(m[2]);
  } catch {
    // A malformed escape names no dispatch.
    return undefined;
  }
  return {
    repoId: Number(m[1]),
    dispatchId,
    jobId: Number(m[3]),
    rest: m[4] ?? "",
  };
}

export type { RunnerJob, RunnerOf, RunnerPath };
export { jobBase, runnerBase, runnerPath };
