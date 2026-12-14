// Runners: types (program projects/runner/notebooks/server.md).
//
// A runner is a machine (later a cloud account or a container pool) a person or an org registers
// to run their agents' sessions. Its owner's Account DO keeps the list and each runner's
// credential; its queue of jobs, and its view of the sessions on it, live in a RunnerQueue DO of
// its own (runners/runner-queue.ts), one per runner, so one owner's runners never queue behind
// each other or behind the owner's token checks.

/** What a runner is. Only `local` exists yet; the others are the same protocol on other machines. */
export const RUNNER_KINDS = ["local"] as const;
export type RunnerKind = (typeof RUNNER_KINDS)[number];

/** Most runners one account registers (each a row and a credential in its Account DO). */
export const MAX_RUNNERS = 100;
/** Most sessions a runner runs at once: the person's hard limit can't exceed this. */
export const MAX_CAPACITY = 64;
/** A runner's capacity when its owner doesn't say. */
export const DEFAULT_CAPACITY = 4;

/** A runner as its owner's Account DO keeps it (the credential only as its hash). */
/** A runner is online when it called within this long (its takes long-poll ≤ 50 s; last use is touched once a minute). */
export const ONLINE_MS = 3 * 60_000;

/** The runner a start that names none goes to, and how it stands. */
export interface RunnerPick {
  readonly id: string;
  readonly name: string;
  readonly capacity: number;
  /** Its owner's agents with a live session on it. */
  readonly live: number;
  /** When it last called githost; null: never. */
  readonly seenAt: number | null;
  readonly online: boolean;
}

export interface RunnerRow {
  readonly id: string;
  readonly name: string;
  readonly kind: RunnerKind;
  readonly capacity: number;
  readonly createdAt: number;
  readonly createdBy: string;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
}

/** The owner a runner credential verified as: the runner's id, and whose it is. */
export interface RunnerCaller {
  readonly runner: string;
  readonly owner: {
    readonly login: string;
    readonly id: number;
    readonly type: "User" | "Organization";
  };
}

/**
 * What githost asks a runner to do. `fresh` is renew: end the live session, start a new one in its
 * folder. `resume`: start a stopped agent's new session by resuming its last one's conversation
 * (`resumes`, `native_id`) in its folder, or fresh there when it can't, saying why.
 */
export const JOB_KINDS = [
  "start",
  "wake",
  "fresh",
  "stop",
  "retire",
  "resume",
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** A goal: an issue (a number in a repository) or an issue file (a path in one). */
export type Goal =
  | { readonly repo: string; readonly number: number }
  | { readonly repo: string; readonly path: string };

/**
 * The agent a job is for, as the runner needs it to set up a folder and commit as it: `name` and
 * `email` are its git identity (accounts/git-identity.ts gitIdentity), which the runner sets as
 * GIT_AUTHOR_* and GIT_COMMITTER_* for the session, so nothing falls back to the machine's.
 */
export interface JobAgent {
  readonly login: string;
  readonly name: string;
  readonly email: string;
}

/** One repository's work at a session's end, as the runner kept it (or couldn't). */
export interface KeptWork {
  readonly repo: string;
  readonly ref?: string;
  readonly sha?: string;
  /** Not kept: nothing to keep, skipped, or failed. */
  readonly result?: "nothing" | "skipped" | "failed";
  /** Why, in a few short lines. */
  readonly notes?: readonly string[];
}

/** A job as a runner takes it. */
export interface Job {
  readonly id: string;
  readonly kind: JobKind;
  readonly agent: JobAgent;
  /** The githost session the job is about (for `fresh`, the new one). */
  readonly session: string;
  /** `fresh`: the session it ends. */
  readonly ends?: string;
  /** `resume`: the stopped session whose conversation it resumes, and that one's native id. */
  readonly resumes?: string;
  readonly native_id?: string;
  readonly goal?: Goal;
  /** The starter's words to the session, if any. */
  readonly message?: string;
  readonly repos?: readonly { readonly url: string; readonly dir?: string }[];
  /** Whose act queued it (who started, stopped, renewed, woke or retired it); none for a wake
   * a delivery asked for. */
  readonly by?: string;
  /** False: the session's program keeps no transcripts, so the runner uploads none. */
  readonly transcripts?: false;
  /** When the lease lapses and the job is offered again (ms). */
  readonly lease_until: number;
}

/** What a job asks, before it is queued (no id or lease yet). */
export type JobSpec = Omit<Job, "id" | "lease_until">;

/** A runner's answer to a job. */
export interface JobResult {
  readonly ok: boolean;
  readonly native_id?: string;
  readonly workdir?: string;
  readonly error?: string;
  /** `resume`: whether it resumed the old conversation; if not, why it started fresh. */
  readonly resumed?: boolean;
  readonly why?: string;
  /** Ended work pushed before a stop, fresh or retire: what was kept where. */
  /** Each repository's work: kept at `ref` (`sha`), or not, with `result` and why in `notes`. */
  readonly kept?: readonly KeptWork[];
  /** Processes the runner ended after the session. */
  readonly swept?: readonly {
    readonly pid: number;
    readonly command: string;
  }[];
  /** Disk given back (retire). */
  readonly reclaimed?: { readonly bytes: number; readonly path: string };
}

/**
 * A session's state. `stopping` keeps its tokens valid until the runner acks the stop, fresh or
 * retire, since the ended work is pushed as the agent.
 */
export const SESSION_STATES = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
] as const;
export type SessionState = (typeof SESSION_STATES)[number];

/** A session as its runner's queue sees it. */
export interface QueueSession {
  readonly id: string;
  readonly agent: string;
  readonly state: SessionState;
  readonly nativeId: string | null;
  readonly since: number;
  readonly why: string | null;
}

/** The runner's reconcile: what it believes it holds. */
export interface Report {
  readonly sessions: readonly {
    readonly session: string;
    readonly agent: string;
    readonly native_id?: string;
    readonly state: "running" | "asleep" | "ended";
    readonly why?: string;
  }[];
  readonly folders: readonly {
    readonly agent: string;
    readonly bytes: number;
  }[];
  readonly disk_free?: number;
}

/** Most sessions and folders one report may carry (413 past it). */
export const REPORT_MAX_SESSIONS = 200;
export const REPORT_MAX_FOLDERS = 500;

/** githost's answer to a report: sessions the runner should stop, and ones githost doesn't know. */
export interface ReportAnswer {
  /** Live on the runner, but ended (or ending) here: stop them. */
  readonly stop: readonly string[];
  /** Sessions the runner holds that githost has no record of on this runner: stop them too. */
  readonly unknown: readonly string[];
}

/** How long a taken job is leased before it is offered again. */
export const LEASE_MS = 120_000;
/** Longest a take waits for a job (s). */
export const WAIT_MAX_S = 50;
/** A job not acked after this many leases fails: the runner can't do it. */
export const MAX_TRIES = 10;
/** Done jobs a queue keeps, newest, for the runner's page. */
export const KEEP_DONE = 200;

// ---- the runner credential ----
//
// `ghn_` + 43 base64url characters (256 random bits) + the owner's login, the shape of every
// githost token (accounts/tokens.ts): the login routes it to its owner's Account DO with no lookup,
// where only its hash is kept, in the runners table. parseToken doesn't know the prefix, so no
// other path takes it for an account's token.
const RUNNER_TOKEN = /^ghn_([A-Za-z0-9_-]{43})(.+)$/;

export function mintRunnerToken(owner: string): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `ghn_${secret}${owner}`;
}

/** The owner login a runner credential names, or null if it isn't one. */
export function runnerTokenOwner(token: string): string | null {
  return RUNNER_TOKEN.exec(token)?.[2] ?? null;
}
