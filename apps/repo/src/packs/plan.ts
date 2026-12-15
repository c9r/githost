// A fetch served from stored packs, with no engine woken (the gateway's fetch/plan.ts, ported):
// when a client's haves cover what the newest packs build on, those packs, back to back, are
// exactly a pack it can take.
//
// Each pack records its cut (the engine's cut.rs): `bottom`, commits outside it whose history holds
// everything its objects point to, proved at receive; and `heads`, the ref values it holds. A set
// of live packs can be streamed when:
// - every pack in it has a cut and no duplicates (no object twice);
// - each pack's bottom is a `have`, or a head of a pack in the set;
// - every `want` is a head of the set.
// Then everything the wants reach is in the set or in the client's history. Packs outside the set
// don't matter: a merge on another branch, which has no cut, doesn't stop a fetch of this one.
import type * as PacksSql from "./packs-sql.ts";

/** The most packs one fetch streams: one ranged R2 get each, one after another (≤ 6 connections). */
const MAX_STREAM_PACKS = 8;

/**
 * Bytes of streamed packs a client may already hold part of (a pack with a head it has: a repack's
 * output usually) before the engine's exact pack is worth waking it for.
 */
const MAX_REDUNDANT_BYTES = 4 << 20;

/** Packs a stream's object count must stay under: a pack header's count is 32 bits. */
const MAX_PACK_OBJECTS = 2 ** 32;

interface StreamPlan {
  /** The packs, oldest first. */
  readonly packs: readonly PacksSql.Val[];
  /** Haves the server is known to hold (bottoms and heads): what to acknowledge. */
  readonly common: readonly string[];
}

/**
 * A full clone's stream: every live pack, when there are a few with no duplicates. Undefined when
 * the engine must build the pack (too many packs, a duplicate, nothing stored).
 */
function planClone(packs: readonly PacksSql.Val[]): StreamPlan | undefined {
  if (
    packs.length === 0 ||
    packs.length > MAX_STREAM_PACKS ||
    packs.some((p) => p.duplicates !== 0) ||
    objectsOf(packs) >= MAX_PACK_OBJECTS
  )
    return undefined;
  return { packs, common: [] };
}

/**
 * The fewest packs (in live order, at most MAX_STREAM_PACKS) a client with `haves` can take whole
 * for `wants`: the packs whose heads are the wants, and the packs whose heads are their bottoms,
 * down to bottoms the client has. Undefined when there are none.
 */
function planStream(
  packs: readonly PacksSql.Val[],
  wants: readonly string[],
  haves: readonly string[],
): StreamPlan | undefined {
  if (wants.length === 0 || haves.length === 0) return undefined;
  const have = new Set(haves);
  const byHead = new Map<string, PacksSql.Val & { cut: PacksSql.Cut }>();
  for (const p of packs) {
    const cut = p.cut;
    if (cut !== null && p.duplicates === 0)
      for (const h of cut.heads) byHead.set(h, { ...p, cut });
  }
  const chosen = new Map<string, PacksSql.Cut>();
  const queue = wants.filter((w) => !have.has(w));
  for (let w = queue.pop(); w !== undefined; w = queue.pop()) {
    const p = byHead.get(w);
    if (p === undefined) return undefined;
    if (chosen.has(p.key)) continue;
    chosen.set(p.key, p.cut);
    if (chosen.size > MAX_STREAM_PACKS) return undefined;
    queue.push(...p.cut.bottom.filter((b) => !have.has(b)));
  }
  if (chosen.size === 0) return undefined;
  const set = packs.filter((p) => chosen.has(p.key));
  const redundant = set
    .filter((p) => p.cut?.heads.some((h) => have.has(h)) === true)
    .reduce((n, p) => n + p.bytes, 0);
  if (redundant > MAX_REDUNDANT_BYTES || objectsOf(set) >= MAX_PACK_OBJECTS)
    return undefined;
  const known = new Set([
    ...byHead.keys(),
    ...[...chosen.values()].flatMap((c) => c.bottom),
  ]);
  return { packs: set, common: haves.filter((h) => known.has(h)) };
}

function objectsOf(packs: readonly PacksSql.Val[]): number {
  return packs.reduce((n, p) => n + p.objects, 0);
}

export type { StreamPlan };
export { MAX_STREAM_PACKS, objectsOf, planClone, planStream };
