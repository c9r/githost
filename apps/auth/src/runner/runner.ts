// The runner aspect's wire types: the machines a person or an org registers to run its agents'
// sessions. The owner's object keeps the list and each runner's credential (its hash); the runner's
// job queue is its RunnerQueue, in repo.

/** What a runner is. Only `local` exists yet; the others are the same protocol elsewhere. */
const RUNNER_KINDS = ["local"] as const;
type RunnerKind = (typeof RUNNER_KINDS)[number];

/** Most runners one account registers. */
const MAX_RUNNERS = 100;
/** Most sessions a runner runs at once. */
const MAX_CAPACITY = 64;
/** A runner's capacity when its owner doesn't say. */
const DEFAULT_CAPACITY = 4;
/** A runner is online when it called within this long. */
const ONLINE_MS = 3 * 60_000;

/** A runner as its owner sees it. */
interface RunnerView {
  readonly id: string;
  readonly name: string;
  readonly kind: RunnerKind;
  readonly capacity: number;
  readonly createdAt: number;
  readonly createdBy: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
}

/** GET /runners. */
interface RunnerList {
  readonly runners: readonly RunnerView[];
}

/** POST /runners. */
interface RunnerCreateBody {
  readonly name: string;
  readonly kind: RunnerKind;
  /** Null: DEFAULT_CAPACITY. */
  readonly capacity: number | null;
}

/** POST /runners' answer: the credential is shown once. */
interface RunnerCreated {
  readonly runner: RunnerView;
  readonly token: string;
}

/** PUT /runners/:id/capacity. */
interface RunnerCapacity {
  readonly capacity: number;
}

/** POST /runner/verify's answer: runner claims for its RunnerQueue, and whose it is. */
interface RunnerVerified {
  /** The runner claims (lib's claims, iss auth), audience the runner's RunnerQueue. */
  readonly seal: string;
  readonly runner: string;
  readonly ownerId: number;
}

/** POST /runners/pick. */
interface RunnerPickBody {
  /** The agent whose session starts. */
  readonly agentId: number;
  /** The runner asked for; null: the least loaded one online. */
  readonly runner: string | null;
}

/** POST /runners/pick's answer. */
type RunnerPick =
  | {
      readonly picked: true;
      readonly id: string;
      readonly name: string;
      readonly capacity: number;
      /** The owner's agents with a live session on it. */
      readonly live: number;
      readonly seenAt: number | null;
      readonly online: boolean;
    }
  | { readonly picked: false; readonly why: "none" | "full" | "offline" };

export type {
  RunnerKind as Kind,
  RunnerView as View,
  RunnerList as List,
  RunnerCreateBody as CreateBody,
  RunnerCreated as Created,
  RunnerCapacity as Capacity,
  RunnerVerified as Verified,
  RunnerPickBody as PickBody,
  RunnerPick as Pick,
};
export { DEFAULT_CAPACITY, MAX_CAPACITY, MAX_RUNNERS, ONLINE_MS, RUNNER_KINDS };
