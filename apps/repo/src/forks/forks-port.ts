// What the forks aspect reaches outside its own object, as one interface so tests fake it: the
// parent's refs page and the network's ledger. Each call is one subrequest, under repo's own seal
// (ports.ts): S(repo, "fork") at the parent, S(repo, "network") at the ledger.
import type * as Acts from "../acts/acts.ts";
import type { Principal } from "@githost/lib/claims";
import type * as Repo from "../repo/repo.ts";
import type * as Forks from "./forks.ts";

interface ForksPort {
  /**
   * The parent's refs after `after`, and its live packs; "gone" once it isn't live, forgot the
   * fork, or is less widely read than the fork's `visibility`.
   */
  refsPage(
    parentId: number,
    forkId: number,
    after: string,
    visibility: Repo.Visibility,
  ): Promise<Forks.RefsPage | "gone">;
  /**
   * The head's live pack keys, lent to `baseRepoId` for one call's grant (the head's `forks/lend`):
   * "refused" when the head isn't in network `networkId` (or isn't live). `track`: a branch the
   * base is opening a pull from, which the head records so its pushes tell the base, and whose tip
   * the answer carries (null when there's no such branch). `reader`: whom it's read for (the
   * pull's author); "unreadable" once they can't read the head. `caller`: the reader's own claims
   * when they're the caller now (Forks.Loan's `caller`).
   */
  lend(
    headRepoId: number,
    base: Forks.Borrower,
    networkId: number,
    track: string | null,
    reader: Acts.Def,
    caller: Principal | null,
  ): Promise<Forks.Lent | "refused" | "unreadable">;
  /**
   * The parent's live keys and its branch `branch`'s tip, lent to fork `forkId` (the parent's
   * `forks/lend` with `ref`): merge-upstream's one read of its parent, for its caller `reader`.
   * "refused" outside the network; "unreadable" when the caller can't read the parent, decided
   * with `caller`, its own claims, when it has them.
   */
  upstream(
    parentId: number,
    fork: Forks.Borrower,
    networkId: number,
    branch: string,
    reader: Acts.Def,
    caller: Principal | null,
  ): Promise<Forks.Lent | "refused" | "unreadable">;
  /**
   * Tell base `baseRepoId` that branch `body.ref` here moved (its `forks/synchronized`): how many
   * of its open pulls it heads, or "gone" once the base isn't live.
   */
  /**
   * Tell base `baseRepoId` that repository `headRepoId` (this one) was deleted (its
   * `forks/head-gone`): `packs`, which the ledger holds for it, keep its pulls from here their
   * heads: listed there when `lent` (a public head), else only adopted from (forks/adopt). It marks
   * those pulls head-gone, ≤ 100 a call, naming `by`, who deleted it (null: not known). "gone" once
   * the base isn't live.
   */
  headGone(
    baseRepoId: number,
    headRepoId: number,
    packs: readonly Forks.Pack[],
    lent: boolean,
    by: Repo.Actor | null,
  ): Promise<Forks.HeadGoneAnswer | "gone">;
  synchronized(
    baseRepoId: number,
    body: Forks.Synchronized,
  ): Promise<Forks.SynchronizedAnswer | "gone">;
  /**
   * Of `readers` (≤ MAX_READERS), those who read head repository `headRepoId` now, and
   * `branch`'s tip there now (its `forks/readers`); "gone" once it isn't live.
   */
  readers(
    headRepoId: number,
    readers: readonly Repo.Actor[],
    branch: string,
  ): Promise<Forks.ReadersAnswer | "gone">;
  /** `holder` borrows `keys` (≤ MAX_LEDGER_KEYS) in network `networkId`. */
  borrow(
    networkId: number,
    holder: number,
    keys: readonly string[],
  ): Promise<void>;
  /** `holder` gives `keys` back; the keys no one holds any longer. */
  release(
    networkId: number,
    holder: number,
    keys: readonly string[],
  ): Promise<readonly string[]>;
}

export type { ForksPort as Port };
