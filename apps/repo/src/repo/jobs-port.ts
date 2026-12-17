// What the Repo Domain needs of the engine's JobDomain (one per CI job, named `<repoId>-<jobId>`,
// apps/engine/src/job-domain.ts), as one interface, so tests fake it with no namespace. Each call is
// one subrequest, under repo's service claim for `runner.job` (ports.ts).
import type * as Plan from "@githost/engine/plan";
import type * as Keys from "../keys/keys.ts";

/** A job as its runner takes it (crates/runner one.rs JobReq), less the credential its object adds. */
interface JobsJob {
  /** The repository's id, as the runner's paths carry it. */
  readonly repoId: string;
  readonly jobId: number;
  /** `owner/name`. */
  readonly repo: string;
  readonly sha: string;
  readonly branch: string | null;
  readonly workflow: { readonly path: string; readonly source: string };
  /** Its id in the file; `key` and `name` are its own. */
  readonly job: string;
  readonly key: string;
  readonly name: string;
  readonly matrix: Plan.JsonObject;
  readonly strategy: Plan.JsonObject;
  readonly needs: Plan.JsonObject;
  readonly github: Plan.JsonObject;
  readonly inputs: Plan.Json;
  readonly vars: { readonly [name: string]: string };
  readonly secrets: { readonly [name: string]: string };
  /** It has every secret its run may have, since the file doesn't say which it uses. */
  readonly allSecrets: boolean;
  /**
   * The Container size its `runs-on` names, undefined for the default. Its object starts the Container
   * at that size and takes it off before its runner sees the job.
   */
  readonly instance: Plan.Instance | undefined;
  readonly githubToken: string;
  /**
   * The saved keys it may use, by stand-in (the keys object's JobAnswer): its object takes them off before
   * its runner sees the job. `shadowed`: saved keys a workflow secret of the same name gives instead.
   * `everyKey`: its file doesn't say which it uses, so it has every one. None for an untrusted plan's.
   */
  readonly keys: readonly Keys.Held[];
  readonly shadowed: readonly string[];
  readonly everyKey: boolean;
}

/** What became of a start. */
type JobsStarted =
  /** Its container is starting, or (`handed`) its runner has the job. */
  | { readonly kind: "taken"; readonly handed: boolean }
  /** Never: its runner refused it, or its object says it's over. */
  | { readonly kind: "refused"; readonly error: string }
  | { readonly kind: "retry"; readonly error: string };

interface JobsPort {
  /** Start the job's container and give it the job. Asked again, the same start. Never throws. */
  start(job: JobsJob): Promise<JobsStarted>;
  /** Tell the job's runner to stop: best effort, its next report's answer says so too. */
  cancel(repoId: number, jobId: number): Promise<void>;
  /** The job is over: its container is destroyed, and never started again. Throws when it can't say so. */
  stop(repoId: number, jobId: number): Promise<void>;
}

export type { JobsJob as Job, JobsStarted as Started, JobsPort as Port };
