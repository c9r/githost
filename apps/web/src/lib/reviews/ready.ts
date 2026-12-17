// Which pull requests are ready for a person: one rule for Home's "For you" and /agents' Ready for
// you, so the two never disagree (design-head on program#393). Pure: no reads here, so the rule is
// tested without a server (test/ready.test.ts).
import type * as ReadsClient from "@githost/repo/reads";

/** An entry of repo's merged reads, as readReviews lists it. */
type Listed = ReadsClient.ReviewsAnswer["reviews"][number];
type ListedPull = NonNullable<Listed["pull"]>;

/** What the rule reads of an entry: any Listed is one. */
export type ReadyEntry = Pick<
  Listed,
  "authorId" | "state" | "role" | "queue"
> & {
  readonly pull: Pick<
    ListedPull,
    "draft" | "mergeable" | "failingRequired" | "myVerdict" | "waitingOn"
  > | null;
};

/**
 * Why a pull request is ready for the viewer:
 * - `named`: githost's waiting-on names them (a review they were asked for, or their turn);
 * - `theirs`: it's by an agent they answer for and waits on review, though nobody was asked (agents
 *   often ask nobody, and the person they answer to is who'd review it);
 * - `merge`: it's approved, and they can merge it.
 */
export type ReadyWhy = "named" | "theirs" | "merge";

/** The roles that merge. */
const MERGES: ReadonlySet<Listed["role"]> = new Set([
  "write",
  "maintain",
  "admin",
]);

/**
 * Why `e` is ready for `viewer`, or null. Never a closed one, one they wrote, a draft, a conflict,
 * one a required check fails, one already in the merge queue, or a review they've given a verdict on
 * at its current head. A scratch repository's pull request that nobody asked about is none of the three.
 * `answersFor` says whether the viewer answers for an account (their agents and their orgs'); `here`,
 * whether its author is still here: a revoked or retired agent's pull request reaches nobody (journey 5;
 * the directory marks a retired agent revoked too, so peopleAndNames' `revoked` answers both).
 */
export function readyFor(
  e: ReadyEntry,
  viewer: number | null,
  answersFor: (accountId: number) => boolean,
  here: (accountId: number) => boolean,
): ReadyWhy | null {
  const { pull } = e;
  if (
    pull === null ||
    viewer === null ||
    e.state !== "open" ||
    e.authorId === viewer ||
    pull.draft ||
    pull.mergeable === "conflicting" ||
    pull.failingRequired.length > 0 ||
    e.queue !== null ||
    !here(e.authorId)
  )
    return null;
  const { kind, accounts } = pull.waitingOn;
  // An approver merges what they approved, so their own verdict doesn't take this one away.
  if (kind === "merger") return MERGES.has(e.role) ? "merge" : null;
  if (pull.myVerdict !== null && pull.myVerdict.current) return null;
  if (accounts.includes(viewer)) return "named";
  if (kind === "reviewers" && answersFor(e.authorId)) return "theirs";
  return null;
}

/** Newest first: the most recently updated leads (Home shows six, /agents one line per agent). */
export const newestFirst = (
  a: Pick<Listed, "updatedAt">,
  b: Pick<Listed, "updatedAt">,
): number => b.updatedAt - a.updatedAt;
