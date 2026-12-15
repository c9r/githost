// What the forks aspect reaches outside its own object, as one interface so tests fake it: the
// parent's refs page and the network's ledger. Each call is one subrequest, under repo's own seal
// (ports.ts): S(repo, "fork") at the parent, S(repo, "network") at the ledger.
import type * as Forks from "./forks.ts";

interface ForksPort {
  /** The parent's refs after `after`, and its live packs; "gone" once it isn't live or forgot the fork. */
  refsPage(
    parentId: number,
    forkId: number,
    after: string,
  ): Promise<Forks.RefsPage | "gone">;
  /**
   * The head's live pack keys, lent to `baseRepoId` for one call's grant (the head's `forks/lend`):
   * "refused" when the head isn't in network `networkId` (or isn't live). `track`: a branch the
   * base is opening a pull from, which the head records so its pushes tell the base.
   */
  lend(
    headRepoId: number,
    base: Forks.Borrower,
    networkId: number,
    track: string | null,
  ): Promise<readonly string[] | "refused">;
  /**
   * The parent's live keys and its branch `branch`'s tip, lent to fork `forkId` (the parent's
   * `forks/lend` with `ref`): merge-upstream's one read of its parent. "refused" outside the network.
   */
  upstream(
    parentId: number,
    fork: Forks.Borrower,
    networkId: number,
    branch: string,
  ): Promise<Forks.Lent | "refused">;
  /**
   * Tell base `baseRepoId` that branch `body.ref` here moved (its `forks/synchronized`): how many
   * of its open pulls it heads, or "gone" once the base isn't live.
   */
  /**
   * Tell base `baseRepoId` that repository `headRepoId` (this one) was deleted (its
   * `forks/head-gone`): it lists `packs`, which the ledger holds for it, so its pulls from here keep
   * their heads, and marks those pulls head-gone, ≤ 100 a call. "gone" once the base isn't live.
   */
  headGone(
    baseRepoId: number,
    headRepoId: number,
    packs: readonly Forks.Pack[],
  ): Promise<Forks.HeadGoneAnswer | "gone">;
  synchronized(
    baseRepoId: number,
    body: Forks.Synchronized,
  ): Promise<Forks.SynchronizedAnswer | "gone">;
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
