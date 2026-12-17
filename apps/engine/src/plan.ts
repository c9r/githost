// What a run's jobs are, and which go next: the planning calls repo makes of EngineService, as they
// cross the wire (crates/workflow's plan.rs has the other half, and says what each means). Types
// alone, so repo shares them. A workflow file may be hostile and so may what's planned from it: repo
// checks the answer against its own limits before it acts on it.

type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };

/** A pull request's part of an event. */
interface PlanPull {
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headRef: string;
  readonly action?: string | undefined;
  readonly fork?: boolean | undefined;
  readonly author?: string | undefined;
  readonly headRepo?: string | undefined;
}

/** What happened, as repo's dispatch has it. */
interface PlanEvent {
  readonly repo: string;
  readonly event: string;
  readonly sha: string;
  readonly ref: string;
  readonly before?: string | undefined;
  readonly actor: string;
  readonly pr?: PlanPull | undefined;
  /** GitHub's action for an event whose types aren't a pull's (`release`'s), judged against `types`. */
  readonly action?: string | undefined;
  readonly mergeGroup?:
    | { readonly baseRef: string; readonly baseSha: string }
    | undefined;
  readonly inputs?: JsonObject | undefined;
  /** GitHub's webhook body, for an event repo judged itself: laid over `github.event`. */
  readonly payload?: JsonObject | undefined;
  readonly vars?: { readonly [name: string]: string } | undefined;
  /** Which attempt this is: absent, the first. */
  readonly runAttempt?: number | undefined;
  /** Where people reach githost: github.server_url, and the API's addresses under it. */
  readonly serverUrl?: string | undefined;
  /** The repository's default branch: github.event.repository.default_branch. */
  readonly defaultBranch?: string | undefined;
}

/** POST /plan/start: which of a commit's workflows an event starts, each with its jobs. */
interface PlanStart {
  readonly files: readonly {
    readonly path: string;
    readonly content: string;
  }[];
  readonly event: PlanEvent;
  /** The head commit, as `github.event.head_commit`. */
  readonly commit?: Json | undefined;
  /** These start whatever their `on:` says, and nothing else does. */
  readonly only?: readonly string[] | undefined;
  /** Whether `changed` was read; until it is, a `paths:` filter answers `needsChanged`. */
  readonly changedRead?: boolean | undefined;
  /** The files the event changed; null when that can't be known, which passes every filter. */
  readonly changed?: readonly string[] | null | undefined;
}

interface PlanGroup {
  readonly group: string;
  readonly cancelInProgress: boolean;
}

/** A job of a run: one of the file's, or one combination of its matrix. */
interface PlanJob {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly needs: readonly string[];
  readonly permissions: { readonly [scope: string]: string };
  readonly matrix: JsonObject;
  readonly strategy: JsonObject;
  /** It stands for a matrix that waits for an earlier job's outputs. */
  readonly late: boolean;
}

interface PlanRun {
  readonly path: string;
  readonly name: string;
  /** It can't run, and why. */
  readonly error?: string | undefined;
  readonly title?: string | undefined;
  readonly concurrency?: PlanGroup | undefined;
  readonly github: Json;
  readonly inputs: Json;
  readonly jobs: readonly PlanJob[];
}

interface PlanStarted {
  readonly needsChanged: boolean;
  readonly runs: readonly PlanRun[];
  /** The workflows the event doesn't start: one that only runs by hand is listed all the same. */
  readonly others: readonly { readonly path: string; readonly name: string }[];
}

/** A run's job as it stands. */
interface PlanJobNow {
  readonly id: string;
  readonly key: string;
  readonly matrix: JsonObject;
  readonly strategy: JsonObject;
  readonly late: boolean;
  readonly state: "waiting" | "active" | "done";
  readonly conclusion: string | null;
  readonly continues: boolean;
  readonly outputs: { readonly [name: string]: string };
}

/** POST /plan/step: what a run does next. */
interface PlanStep {
  readonly path: string;
  readonly source: string;
  readonly github: Json;
  readonly inputs: Json;
  readonly vars: { readonly [name: string]: string };
  readonly cancelled: boolean;
  readonly jobs: readonly PlanJobNow[];
}

/** A Container size a job's `runs-on` may name (crates/workflow runs_on.rs SIZES). */
type PlanInstance = "standard-1" | "standard-2" | "standard-3" | "standard-4";

interface PlanReady {
  readonly key: string;
  readonly needs: JsonObject;
  readonly concurrency?: PlanGroup | undefined;
  readonly continues: boolean;
  /** The secrets it names. */
  readonly secrets: readonly string[];
  /** It reads them in a way that names none, so it needs every one its run may have. */
  readonly allSecrets: boolean;
  /** The size its `runs-on` names; absent for the default (runner-start.ts DEFAULT_INSTANCE). */
  readonly instance?: PlanInstance | undefined;
}

/** In the order repo applies them. */
interface PlanStepped {
  readonly expand: readonly {
    readonly key: string;
    readonly jobs: readonly PlanJob[];
  }[];
  readonly end: readonly {
    readonly key: string;
    readonly conclusion: "failure" | "cancelled" | "skipped";
    readonly error?: string | undefined;
  }[];
  readonly ready: readonly PlanReady[];
  readonly cancel: readonly string[];
}

/** A planning call's answer, or why these files can't be planned: final, so never tried again. */
type Planned<T> =
  | { readonly ok: T; readonly error?: undefined }
  | { readonly ok?: undefined; readonly error: string };

export type {
  Json,
  JsonObject,
  PlanEvent as Event,
  PlanGroup as Group,
  PlanInstance as Instance,
  PlanJob as Job,
  PlanJobNow as JobNow,
  PlanPull as Pull,
  PlanReady as Ready,
  PlanRun as Run,
  PlanStart as Start,
  PlanStarted as Started,
  PlanStep as Step,
  PlanStepped as Stepped,
  Planned,
};
