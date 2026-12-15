// The Network Domain's contract (forks.md, "The ledger"): one object per fork network, named
// `n<rootRepoId>`, holding who borrows which pack. Only repo calls it, under its own `network` seal:
// no other Worker binds the class.

/** Most keys one borrow or release names: one bounded call (plat-limits2's choke-points row 10). */
const MAX_LEDGER_KEYS = 1000;

/** POST /borrow and POST /release: a holder (a repository id) and the pack keys it takes or gives back. */
interface NetworkHolding {
  readonly holder: number;
  readonly keys: readonly string[];
}

/** POST /release's answer: the keys no one holds any longer, for the caller to delete from R2. */
interface NetworkReleased {
  readonly deletable: readonly string[];
}

/** The object's name for network `networkId`. */
const networkName = (networkId: number): string => "n" + String(networkId);

/** The repository whose prefix holds `key` (`r<id>/…`), or undefined for a key that isn't a pack's. */
function ownerOf(key: string): number | undefined {
  const m = /^r(\d+)\//.exec(key);
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

export type { NetworkHolding as Holding, NetworkReleased as Released };
export { MAX_LEDGER_KEYS, networkName, ownerOf };
