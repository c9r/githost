// What a run goes on with and where each of its jobs is (migrations/ci/0026-jobs-apart.sql). The
// planner's own shapes are the engine's (@githost/engine/plan).
import type * as Plan from "@githost/engine/plan";

type PlansPhase =
  | "waiting"
  | "group"
  | "place"
  | "starting"
  | "running"
  | "stopping"
  | "over";

/** An unfinished run's plan. */
interface PlansRun {
  readonly runId: number;
  readonly attempt: number;
  readonly path: string;
  readonly source: string;
  /** The `github` context its jobs get, the run's id, number and attempt in it. */
  readonly github: Plan.JsonObject;
  readonly inputs: Plan.Json;
  /** The branch a checkout puts HEAD on; null leaves it detached. */
  readonly branch: string | null;
  /** Whether its jobs may have the repository's secrets. */
  readonly trusted: boolean;
  /** It waits for its concurrency group. */
  readonly held: boolean;
  readonly tries: number;
}

interface PlansJobDef {
  readonly jobId: number;
  readonly runId: number;
  /** Its id in the file: a matrix's jobs share one. */
  readonly fileId: string;
  readonly matrix: Plan.JsonObject;
  readonly strategy: Plan.JsonObject;
  /** It stands for a matrix that waits for an earlier job's outputs. */
  readonly late: boolean;
  readonly phase: PlansPhase;
  readonly continues: boolean;
  readonly outputs: PlansOutputs;
}

interface PlansJob extends PlansJobDef {
  readonly needs: Plan.JsonObject;
  /** The secrets it names; "all" when its file doesn't say which, so it gets every one its run may have. */
  readonly secrets: readonly string[] | "all";
  readonly placedAt: number | null;
  readonly sentAt: number | null;
  readonly nextAt: number | null;
  readonly seenAt: number | null;
  readonly cancelAt: number | null;
  readonly tries: number;
  readonly error: string | null;
  /** The Container size its `runs-on` names, once it's ready; undefined for the default. */
  readonly instance: Plan.Instance | undefined;
}

type PlansOutputs = { readonly [name: string]: string };

export type {
  PlansPhase as Phase,
  PlansRun as Run,
  PlansJobDef as JobDef,
  PlansJob as Job,
  PlansOutputs as Outputs,
};
