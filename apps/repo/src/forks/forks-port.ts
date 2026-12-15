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
   * "refused" when the head isn't in network `networkId` (or isn't live).
   */
  lend(
    headRepoId: number,
    baseRepoId: number,
    networkId: number,
  ): Promise<readonly string[] | "refused">;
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
