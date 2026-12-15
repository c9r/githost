// Incremental fetches in the Worker: when a client's haves cover what the newest stored packs
// build on, those packs, sent back to back, are exactly a pack the client can take, and no engine
// needs to wake. The commonest read an agent makes, fetching what was pushed since its last fetch,
// is one ranged R2 get per pack.
//
// Each pack records its cut (crates/engine/src/cut.rs): `bottom`, commits outside it whose
// history holds everything its objects point to, proved by the engine at receive; and `heads`,
// the ref values it holds. A set of live packs can be streamed when:
// - every pack in it has a cut and no duplicates (as for streamed clones: no object twice);
// - each pack's bottom is a `have`, or a head of a pack in the set (whose own history is then
//   covered the same way, down to the haves);
// - every `want` is a head of the set (so what it reaches is in the set or the haves').
// Then everything the wants reach is in the set or in the client's history. The client gets
// what the set holds besides (objects of other refs pushed in the same pack, or a repack's output
// it holds part of: bounded), whose links resolve in its history too, so even
// `transfer.fsckObjects` finds nothing missing. Packs outside the set don't matter: a merge or an
// API commit on another branch, which has no cut, doesn't stop a fetch of this one.
import { MAX_STREAM_PACKS } from "../packstore";
import type { PackCut, PackRow } from "../repo";

export type CutRow = PackRow & { cut: PackCut | undefined };

export function splitOids(s: string): string[] {
  return s === "" ? [] : s.split(",");
}

/**
 * The cut of a repack's output: the merged packs' bottoms, less the heads among them, and their
 * heads. Only when nothing is dropped from the merge (no live pack holds duplicates, so no object
 * of the merge is in a kept pack) and every merged pack has a cut; else none.
 */
export function mergedCut(
  packs: CutRow[],
  merge: Set<string>,
): PackCut | undefined {
  if (packs.some((p) => p.duplicates > 0)) return undefined;
  const merged = packs.filter((p) => merge.has(p.key));
  const cuts = merged.map((p) => p.cut);
  if (cuts.some((c) => c === undefined)) return undefined;
  const heads = new Set(cuts.flatMap((c) => c!.heads));
  const bottom = new Set(
    cuts.flatMap((c) => c!.bottom).filter((b) => !heads.has(b)),
  );
  return { bottom: [...bottom], heads: [...heads] };
}

/**
 * Bytes of streamed packs a client may already hold part of (a pack with a head it has: a repack's
 * output usually) before the engine's exact pack is worth waking it for.
 */
export const MAX_REDUNDANT_BYTES = 4 << 20;

export interface StreamPlan {
  packs: PackRow[];
  /** Haves the server is known to hold (bottoms and heads): what to acknowledge. */
  common: string[];
}

/**
 * The fewest packs (in live order, at most MAX_STREAM_PACKS) a client with `haves` can take whole
 * for `wants`: the packs whose heads are the wants, and the packs whose heads are their bottoms,
 * down to bottoms the client has. Undefined when there are none: a want or bottom no streamable
 * pack holds, too many packs, or more than MAX_REDUNDANT_BYTES in packs the client has a head of
 * or in packs that reach back to the first commit.
 */
export function planStream(
  packs: CutRow[],
  wants: string[],
  haves: string[],
): StreamPlan | undefined {
  if (wants.length === 0 || haves.length === 0) return undefined;
  const have = new Set(haves);
  // Only packs with a cut and no duplicates: then no two of them share an object.
  const byHead = new Map<string, CutRow>();
  for (const p of packs)
    if (p.cut !== undefined && p.duplicates === 0)
      for (const h of p.cut.heads) byHead.set(h, p);
  const chosen = new Set<CutRow>();
  const queue = wants.filter((w) => !have.has(w));
  for (let w = queue.pop(); w !== undefined; w = queue.pop()) {
    const p = byHead.get(w);
    if (p === undefined) return undefined;
    if (chosen.has(p)) continue;
    chosen.add(p);
    if (chosen.size > MAX_STREAM_PACKS) return undefined;
    queue.push(...p.cut!.bottom.filter((b) => !have.has(b)));
  }
  if (chosen.size === 0) return undefined;
  const redundant = [...chosen]
    .filter((p) => p.cut!.heads.some((h) => have.has(h)))
    .reduce((n, p) => n + p.bytes, 0);
  if (redundant > MAX_REDUNDANT_BYTES) return undefined;
  // A pack with no bottom reaches back to the first commit: after a repack, the whole repository.
  // A client that sent haves likely holds most of it, whether or not a have is one of the pack's
  // recorded heads (they're the refs at each push; a client's haves are its own tips and their
  // history). Past MAX_REDUNDANT_BYTES the engine sends only the difference: a fetch a few
  // commits behind was sent a 1.1 GB repository whole (the dogfood, 2026-12-15).
  const rootward = [...chosen]
    .filter((p) => p.cut!.bottom.length === 0)
    .reduce((n, p) => n + p.bytes, 0);
  if (rootward > MAX_REDUNDANT_BYTES) return undefined;
  const known = new Set([
    ...byHead.keys(),
    ...[...chosen].flatMap((p) => p.cut!.bottom),
  ]);
  return {
    packs: packs
      .filter((p) => chosen.has(p))
      .map((p) => ({
        key: p.key,
        objects: p.objects,
        bytes: p.bytes,
        duplicates: p.duplicates,
      })),
    common: haves.filter((h) => known.has(h)),
  };
}
