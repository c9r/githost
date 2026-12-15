// What the merge queue needs of plat-actors' MergePath and refs ops, as one interface (settled with
// plat-actors, 2026-12-14), so the queue's steps are tested with fakes and the Domain wires the real
// thing when it lands. Until then `unwiredPath` answers every build as failed (so an entry leaves
// after its attempts, plainly) and refuses every landing: nothing merges half-way.
import type * as Acts from "../acts/acts.ts";
import type * as Issues from "../issues/issues.ts";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Repo from "../repo/repo.ts";

/** Build a group: `head` merged onto `onto` as a new commit (never a fast-forward), as `by`, its enqueuer. */
interface GroupAsk {
  readonly number: number;
  readonly base: string;
  readonly onto: Repo.Oid;
  readonly head: Repo.Oid;
  readonly method: Pulls.MergeMethod;
  readonly message: string;
  readonly enqueuer: Repo.Actor;
}

/**
 * The engine merged it (`oid`, its pack stored), or it conflicts, or a push hook refused it (judged
 * as the enqueuer, non-admin: `.githost/` changes never go through the queue), or the engine
 * failed (counted as an attempt). A transient failure may also throw: the queue retries the step.
 */
type GroupAnswer =
  | { readonly ok: true; readonly oid: Repo.Oid }
  | { readonly ok: false; readonly conflict: readonly string[] }
  | {
      readonly ok: false;
      readonly refused: "hooks";
      readonly lines: readonly string[];
    }
  | { readonly ok: false; readonly failed: string };

/** Land an entry: the base moves from its group's base to its group's head, merging the pull. */
interface LandAsk {
  readonly number: number;
  readonly base: string;
  readonly head: Repo.Oid;
  readonly groupBase: Repo.Oid;
  readonly groupHead: Repo.Oid;
  readonly method: Pulls.MergeMethod;
  readonly enqueuer: Repo.Actor;
}

/**
 * MergePath's prepare, re-judged at landing on the enqueuer's grants as they stand now: can()
 * pulls:merge on the base, path grants over the pull's changes (when path-limited), and the push
 * hooks. Any refusal removes the entry with BRANCH_PROTECTIONS and its reason. Allowed, it answers
 * the enqueuer as can() did (their role, and whether they may bypass the base's rule), and the
 * queue gates the landing as them.
 */
type LandVerdict =
  | {
      readonly ok: true;
      readonly acting: Issues.Acting;
      readonly bypass: boolean;
    }
  | {
      readonly ok: false;
      readonly refused: "merge" | "paths" | "hooks";
      readonly reason: string;
    };

/** A ref write for the queue's own refs (refs/heads/gh-readonly-queue/…): no hooks, never kept. */
interface RefWrite {
  readonly ref: string;
  readonly old: Repo.Oid | null;
  readonly new: Repo.Oid | null;
}

interface QueuePath {
  group(access: Repo.ContextAccess, ask: GroupAsk): Promise<GroupAnswer>;
  prepareLand(access: Repo.ContextAccess, ask: LandAsk): Promise<LandVerdict>;
  /**
   * MergePath's sync apply, inside the caller's transaction: compare the base with `groupBase`,
   * move it to `groupHead` (RefsOps.apply), and record the pull merged. "moved" when the base isn't
   * at `groupBase` any more (nothing written).
   */
  applyLand(access: Repo.ContextAccess, ask: LandAsk): "ok" | "moved";
  /** RefsOps.apply for the queue's refs, inside the caller's transaction, as the enqueuer. */
  writeRefs(
    access: Repo.ContextAccess,
    writes: readonly RefWrite[],
    by: Repo.Actor,
  ): void;
}

const NOT_WIRED = "MergePath isn't connected yet";

/** The Domain's path until plat-actors' MergePath lands: builds fail, landings are refused. */
const unwiredPath: QueuePath = {
  group: () => Promise.resolve({ ok: false, failed: NOT_WIRED }),
  prepareLand: () =>
    Promise.resolve({ ok: false, refused: "merge", reason: NOT_WIRED }),
  applyLand: () => {
    throw new Error(NOT_WIRED);
  },
  writeRefs: (_access, writes) => {
    if (writes.length > 0) throw new Error(NOT_WIRED);
  },
};

/** The Domain's MergePath for the queue: plat-actors' once it lands. */
const domainPath: QueuePath = unwiredPath;

export type {
  GroupAsk,
  GroupAnswer,
  LandAsk,
  LandVerdict,
  RefWrite,
  QueuePath as Path,
};
export { unwiredPath, domainPath };
