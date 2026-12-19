// The merge-queue aspect's types: a base's queue of pull requests, each landing on its own group
// (its head merged onto the group ahead of it) once that group's required checks pass. Ported from
// the gateway's pulls/queue.ts; GitHub's merge queue is the contract (ALLGREEN grouping).
import type * as Acts from "../acts/acts.ts";
import type * as Issues from "../issues/issues.ts";
import type * as Merge from "../merge/merge.ts";
import type * as Repo from "../repo/repo.ts";

type EntryState =
  | "queued"
  | "building"
  | "awaiting_checks"
  | "mergeable"
  | "failed"
  | "locked";

/** A queued pull request, as stored. */
interface Entry {
  readonly number: number;
  readonly base: string;
  readonly seq: number;
  readonly head: Repo.Oid;
  readonly state: EntryState;
  readonly enqueuer: Repo.Actor;
  /** The act that entered it: its group is built and landed within what that could do. */
  readonly by: Acts.Val;
  readonly jump: boolean;
  readonly enqueuedAt: Repo.Millis;
  readonly gen: number;
  readonly attempts: number;
  readonly groupBase: Repo.Oid | null;
  readonly groupHead: Repo.Oid | null;
  readonly groupRef: string | null;
  readonly checksAt: Repo.Millis | null;
  readonly stepAt: Repo.Millis | null;
}

/** An entry as the API shows it: its place and its group. */
interface EntryVal {
  readonly number: number;
  /** The pull's title and who opened it, as the queue page lists them; null when its row is gone. */
  readonly title: string | null;
  readonly author: Repo.Actor | null;
  readonly base: string;
  readonly position: number;
  /** GitHub's MergeQueueEntryState. */
  readonly state:
    | "QUEUED"
    | "AWAITING_CHECKS"
    | "MERGEABLE"
    | "UNMERGEABLE"
    | "LOCKED";
  readonly enqueuer: Repo.Actor;
  readonly jump: boolean;
  readonly enqueuedAt: Repo.Millis;
  readonly head: Repo.Oid;
  readonly group: {
    readonly base: Repo.Oid;
    readonly head: Repo.Oid;
    readonly ref: string;
  } | null;
  /** The group's required checks at its head, as the queue weighs them; null before it's built. */
  readonly checks: GroupChecks | null;
  /**
   * Its group failed while the group ahead is still undecided (githost's, not GitHub's): groups are
   * cumulative, so the failure may be the entry ahead's. It leaves once that one passes, and is
   * rebuilt without it if it fails. GitHub's state stays UNMERGEABLE.
   */
  readonly waitingAhead: boolean;
}

/**
 * A merge group's required checks at its head: each of the rule's contexts with its state, and
 * the verdict the queue lands it on (failure when one fails, pending while one hasn't passed).
 */
interface GroupChecks {
  readonly state: "success" | "failure" | "pending";
  /** A job for one of them waits for a runner (the payer's places are full): its timeout hasn't begun. */
  readonly waiting: boolean;
  readonly contexts: readonly Merge.RequiredCheck[];
}

/** GET /merge-queue: a base's queue, with its configuration. */
interface QueueVal {
  readonly base: string;
  /** The rule's merge queue configuration, or null when the base has none. */
  readonly configuration: {
    readonly timeout: number;
    readonly grouping: "ALLGREEN" | "HEADGREEN";
    readonly maxBuild: number;
    readonly maxMerge: number;
    readonly minMerge: number;
    readonly minWait: number;
    readonly method: "MERGE" | "SQUASH" | "REBASE";
    readonly requiredChecks: readonly string[];
  } | null;
  readonly entries: readonly EntryVal[];
}

/** PUT /pulls/:n/queue. */
interface Enqueue {
  /** The head the caller means: 409 when the pull's head has moved. */
  readonly expectedHead?: Repo.Oid | undefined;
  /** To the front (only someone who may bypass the base's rule). */
  readonly jump?: boolean | undefined;
}

type Removal = Issues.QueueRemoval;

/** A step that may change a base's queue, carried by merge-queue/build and merge-queue/land. */
interface StepRef {
  readonly number: number;
  readonly gen: number;
}

/** A ref write that moved a branch (RefsOps.apply): the pulls it heads follow it (pushedHead). */
interface HeadPush {
  readonly branch: string;
  readonly before: Repo.Oid;
  readonly after: Repo.Oid;
  readonly forced: boolean;
  /** One commit that changes no code (Refs.Write.standsFor): the pulls follow it, and nothing starts over. */
  readonly quiet?: boolean | undefined;
  /** The push's act. */
  readonly act: Acts.Def;
}

export type {
  HeadPush,
  EntryState,
  Entry,
  EntryVal,
  GroupChecks,
  QueueVal,
  Enqueue,
  Removal,
  StepRef,
};
