// Which ref carried each commit a push brought in (a commit page's "pushed … to main"), worked out
// at push time from what the push already holds: its updates and its pack's commits. No history is
// walked: a push that moves one ref carried every commit to it; one that moves several names, for
// now, the commits each update points at, and leaves the rest unknown rather than guess.
import { ZERO_OID } from "../refs/refs.ts";
import type * as ProvenanceSql from "./provenance-sql.ts";

/** One applied update of a push: its ref, the commit it points at, and a tag's peeled commit. */
interface CarryingUpdate {
  readonly name: string;
  readonly new: string;
  readonly peeled?: string | null | undefined;
}

const HEADS = "refs/heads/";

/**
 * The order a commit two updates reach is attributed in: the default branch, other branches by
 * name, then everything else (tags) by name.
 */
function rank(name: string, defaultBranch: string): [number, string] {
  if (name === HEADS + defaultBranch) return [0, name];
  return [name.startsWith(HEADS) ? 1 : 2, name];
}

/**
 * The ref each of a push's commits came in by. One live update (a deletion carries nothing): all of
 * them. Several: each update's commit (a tag's peeled one), the first by `rank` where two share one.
 */
function carriedRefs(
  updates: readonly CarryingUpdate[],
  defaultBranch: string,
): ProvenanceSql.Carried {
  const live = updates.filter((u) => u.new !== ZERO_OID);
  const [only] = live;
  if (only === undefined) return null;
  if (live.length === 1) return only.name;
  const ordered = [...live].sort((a, b) => {
    const [ra, na] = rank(a.name, defaultBranch);
    const [rb, nb] = rank(b.name, defaultBranch);
    return ra !== rb ? ra - rb : na < nb ? -1 : na > nb ? 1 : 0;
  });
  const carried = new Map<string, string>();
  for (const u of ordered)
    for (const oid of [u.new, u.peeled ?? null])
      if (oid !== null && !carried.has(oid)) carried.set(oid, u.name);
  return carried;
}

export type { CarryingUpdate };
export { carriedRefs };
