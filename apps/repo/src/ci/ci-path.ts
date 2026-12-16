// Where a running job's calls about itself go: under `/running/<job>…` at the Repo (`/ci…`) and at
// RepoService (`/ci/<repoId>…`), on that job's own report claims, which the engine signs.

/** The path a job's own calls are under. */
const jobBase = (jobId: number): string => "/running/" + String(jobId);

/** A job's call at RepoService, taken apart. */
interface JobPath {
  readonly repoId: number;
  readonly jobId: number;
  /** What follows the job, with its leading `/`; empty for none. */
  readonly rest: string;
}

const ID = "([1-9]\\d{0,15})";
const JOB = new RegExp("^/" + ID + "/running/" + ID + "((?:/[^/]+)*)$");

/** `/<repoId>/running/<job>…`; undefined for another path. */
function jobPath(path: string): JobPath | undefined {
  const m = JOB.exec(path);
  if (m === null) return undefined;
  return { repoId: Number(m[1]), jobId: Number(m[2]), rest: m[3] ?? "" };
}

export type { JobPath };
export { jobBase, jobPath };
