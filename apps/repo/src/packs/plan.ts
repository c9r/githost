// A fetch served from stored packs, with no engine woken (the gateway's fetch/plan.ts, ported):
// when a client's haves cover what the newest packs build on, those packs, back to back, are
// exactly a pack it can take.
//
// Each pack records its cut (the engine's cut.rs): `bottom`, commits outside it whose history holds
// everything its objects point to, proved at receive; and `heads`, the ref values it holds. A set
// of live packs can be streamed when:
// - every pack in it has a cut, no duplicates (no object twice) and no mark a reader can't read past
//   (holdsUnreadable: a refused ref's tip, or what nobody can name);
// - none is hidden (what only kept tips, drafts, decisions and the queue reach: clone-carries.md);
// - each pack's bottom is a `have`, or a head of a pack in the set;
// - every `want` is a head of the set.
// Then everything the wants reach is in the set or in the client's history. Packs outside the set
// don't matter: a merge on another branch, which has no cut, doesn't stop a fetch of this one.
import {
  MAX_CONCAT,
  MAX_CONCAT_GETS,
  MAX_STREAM_BYTES,
} from "@githost/engine/contract";
import * as PacksSql from "./packs-sql.ts";

/**
 * The most packs one fetch streams beside what it has, or beside a cover: one ranged R2 get each,
 * one after another (≤ 6 connections), within the concat's MAX_CONCAT beside a cover's parts.
 */
const MAX_STREAM_PACKS = MAX_CONCAT;

/**
 * The most packs a full clone streams as they're stored, with no cover: one get each, so as many
 * as one concat's gets (MAX_CONCAT_GETS, its route's declared subrequests), not MAX_STREAM_PACKS,
 * whose 8 leave room for a cover's parts. A repository pushed in a few dozen steps (llvm in about
 * 30) is then cloned cold from its packs at once, with no build.
 */
const MAX_CLONE_PACKS = MAX_CONCAT_GETS;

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

/** Whether a pack is marked at all: it may hold commits no ref reaches. A hidden pack's test, and a fork's. */
const isStray = (p: PacksSql.Val): boolean =>
  p.stray !== undefined && p.stray.length > 0;

/**
 * Whether a visible pack may hold what a reader of this repository mayn't be given: a mark other than
 * a move's (PacksSql.isMoveMark), such as a refused ref's tip or UNKNOWN_TIP (an administrator's
 * removal of a kept tip, a rewrite's doubt). Never handed out whole. A move's mark alone isn't: it
 * says only that a deletion or forced update left its old tip reached by its kept tip, and every
 * object a kept tip reaches may be read by id by any reader of the repository (selectReadable), who
 * is the only one a fetch here serves. Handing such a pack out whole then gives that reader nothing
 * it can't already fetch, and costs only the bytes of what no ref reaches. Without this, on a
 * repository that deletes or force-pushes every few minutes, almost no pack was ever streamed.
 */
const holdsUnreadable = (p: PacksSql.Val): boolean =>
  p.stray !== undefined && p.stray.some((t) => !PacksSql.isMoveMark(t));

/**
 * Why a full clone isn't streamed from the stored packs as they are, or undefined when it is: the
 * engine (or a cover) must build its pack when there are too many packs, a duplicate, a pack that
 * holds what a reader mayn't be given (holdsUnreadable),
 * nothing stored, or more than a stream carries; or when a ref may reach into a hidden pack (one
 * marked since a ref moved), since the packs streamed would then lack what it needs. Logged with
 * each clone that isn't streamed (git-fetch.ts), so a slow first byte says why.
 *
 * What is streamed is every pack that isn't hidden, whatever the clone's wants: a
 * `--single-branch` clone gets the other branches' objects too. Meant: they're reachable from a ref,
 * so it's bytes, never a leak, and the first byte comes at once instead of after a pack is built.
 */
function cloneDeclined(all: readonly PacksSql.Val[]): string | undefined {
  const marked = all.find((p) => p.hidden && isStray(p));
  if (marked !== undefined)
    return `a hidden pack is marked (${marked.key}): a ref may reach into it`;
  const packs = all.filter((p) => !p.hidden);
  if (packs.length === 0) return "nothing stored";
  const why = streamDeclined(packs);
  if (packs.length <= MAX_CLONE_PACKS) return why;
  // Past the cap, the next reason too: whether merging them would be enough.
  const over = `${String(packs.length)} packs, more than ${String(MAX_CLONE_PACKS)}`;
  return why === undefined ? over : `${over}; and ${why}`;
}

/** Why `packs`, visible and any number, aren't one stream as they are, or undefined. */
function streamDeclined(packs: readonly PacksSql.Val[]): string | undefined {
  const duplicated = packs.filter((p) => p.duplicates !== 0);
  if (duplicated.length > 0)
    return `${String(duplicated.length)} packs hold duplicates (${duplicated[0]?.key ?? "?"})`;
  const stray = packs.filter(holdsUnreadable);
  if (stray.length > 0)
    return `${String(stray.length)} packs are marked (${stray[0]?.key ?? "?"}: ${stray[0]?.stray?.slice(0, 3).join(",") ?? ""})`;
  if (objectsOf(packs) >= MAX_PACK_OBJECTS)
    return `${String(objectsOf(packs))} objects, more than a pack holds`;
  if (bytesOf(packs) > MAX_STREAM_BYTES)
    return `${String(bytesOf(packs))} bytes, more than a stream carries`;
  return undefined;
}

/**
 * Why a whole cover isn't re-headed from the stored packs (the engine's rehead.rs: every visible pack
 * back to back under one header, duplicates dropped), or undefined when it is. It holds everything
 * every visible pack holds, so it rests on what planClone's stream rests on: no hidden pack a ref may
 * reach into, and no visible pack holding what a reader mayn't be given (holdsUnreadable: a refused
 * ref's tip, or a removed secret's UNKNOWN_TIP; a move's mark isn't). Unlike a stream, any number of
 * packs and duplicates are fine; the flight's own bounds cap its size.
 */
function reheadDeclined(all: readonly PacksSql.Val[]): string | undefined {
  const marked = all.find((p) => p.hidden && isStray(p));
  if (marked !== undefined)
    return `a hidden pack is marked (${marked.key}): a ref may reach into it`;
  const packs = all.filter((p) => !p.hidden);
  if (packs.length === 0) return "nothing stored";
  const stray = packs.filter(holdsUnreadable);
  if (stray.length > 0)
    return `${String(stray.length)} packs are marked (${stray[0]?.key ?? "?"}: ${stray[0]?.stray?.slice(0, 3).join(",") ?? ""})`;
  if (objectsOf(packs) >= MAX_PACK_OBJECTS)
    return `${String(objectsOf(packs))} objects, more than a pack holds`;
  return undefined;
}

/** A full clone's stream: every live pack but the hidden ones, unless cloneDeclined says why not. */
function planClone(all: readonly PacksSql.Val[]): StreamPlan | undefined {
  if (cloneDeclined(all) !== undefined) return undefined;
  return { packs: all.filter((p) => !p.hidden), common: [] };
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
    if (cut !== null && p.duplicates === 0 && !holdsUnreadable(p) && !p.hidden)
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
  if (
    redundant > MAX_REDUNDANT_BYTES ||
    objectsOf(set) >= MAX_PACK_OBJECTS ||
    bytesOf(set) > MAX_STREAM_BYTES
  )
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

function bytesOf(packs: readonly PacksSql.Val[]): number {
  return packs.reduce((n, p) => n + p.bytes, 0);
}

/**
 * Default merge cap (R_max): the most pack bytes one repack merges. The engine copies a merge one
 * entry at a time (main.rs repack, chunk_size 1), so its memory is about the largest object, not
 * the merge (program notebooks/engine-ceiling.md: +63 MiB for a 453 MB merge of 48 MiB blobs,
 * where 50-entry chunks held 1.8x the merge). What the cap bounds is the engine's disk and a
 * repack's time: a merge's inputs and its one output (written once, main.rs
 * store_counts) are both on the container's disk while it runs, beside the repository's other
 * packs. Each engine class holds repositories small enough that their packs, a merge and a clone
 * fit its disk at once (engine-size.ts).
 */
const REPACK_MAX_BYTES = 4 * 2 ** 30;

/**
 * Geometric repack plan (the gateway's packstore.ts, as is): the indexes of the packs to merge into
 * one (oldest first), or null if no repack is due. `packs` is the live list, oldest first.
 *
 * A pack over half the merge cap `rMax` is frozen: it never merges again, so no repack reads
 * more than `rMax` bytes and any two unfrozen packs fit in one merge. The plan looks only at
 * the unfrozen packs, wherever they sit among frozen ones (a merge is any set of live packs;
 * its output is appended). A repack is due when there are more unfrozen packs than their
 * share of MAX_STREAM_PACKS (what frozen packs leave, but at least half, so frozen packs never
 * make every push repack), or an unfrozen pack overlaps earlier ones (duplicates > 0). Over
 * the unfrozen packs, the merged suffix is the smallest that brings them within their share
 * and takes in every overlapping one; it is shrunk from its old end until it fits under `rMax`,
 * then grown while each kept pack is under twice the size of everything after it and the merge
 * still fits (as `git repack --geometric=2`). With no cap (rMax = Infinity) nothing is frozen,
 * and this is the uncapped geometric plan.
 *
 * Frozen packs count toward MAX_STREAM_PACKS: past it, full clones go to the engine instead of
 * streaming from R2. That happens from MAX_STREAM_PACKS / 2 + 1 frozen packs (the unfrozen packs
 * keep a share of at least half), a repository of more than (MAX_STREAM_PACKS / 2 + 1) × rMax / 2
 * bytes: 10 GiB at the default. No repack collects unreachable objects, frozen or not: a merge
 * copies every object of the packs it merges except those a kept pack holds (main.rs repack), so
 * it drops duplicates only. The frozen-pack rewrite (reclaim) collects them.
 */
function repackPlan(
  packs: readonly { bytes: number; duplicates: number }[],
  max = MAX_STREAM_PACKS,
  rMax = Infinity,
): number[] | null {
  const kept = packs.flatMap((p, i) => (p.bytes > rMax / 2 ? [] : [{ p, i }]));
  const idx = kept.map((k) => k.i);
  const u = kept.map((k) => k.p);
  const n = u.length;
  /** The kept pack at `i`: the loops below stay within [0, n). */
  const at = (i: number) => {
    const p = u[i];
    if (p === undefined) throw new Error(`repackPlan: no pack at ${i} of ${n}`);
    return p;
  };
  const share = Math.max(max - (packs.length - n), Math.ceil(max / 2));
  const firstDup = u.findIndex((p) => p.duplicates > 0);
  if (n <= share && firstDup < 0) return null;
  let from = Math.min(n - 1, share - 1, firstDup < 0 ? n : firstDup);
  let tail = u.slice(from).reduce((a, p) => a + p.bytes, 0);
  while (tail > rMax && from < n - 1) tail -= at(from++).bytes;
  while (
    from > 0 &&
    at(from - 1).bytes < 2 * tail &&
    tail + at(from - 1).bytes <= rMax
  ) {
    from--;
    tail += at(from).bytes;
  }
  // Merging one pack only helps if it overlaps earlier packs.
  if (n - from < 2 && at(from).duplicates === 0) return null;
  return idx.slice(from);
}

/**
 * The cut of a repack's output (the gateway's fetch/plan.ts): the merged packs' bottoms, less the
 * heads among them, and their heads. Only when the merge dropped nothing, since it leaves out what
 * a kept pack holds, and a head with an object left out isn't whole beside a cover; and every merged
 * pack has a cut. Else none.
 *
 * Nothing is dropped when no visible pack it kept shares an object with a merged one (hidden packs
 * aren't given to a merge: jobs-ops start). A pair of packs that share one has `duplicates > 0` on
 * one side (insertPack counts a new pack against all listed, a merge's and a rewrite's output hold
 * none an older pack does): on the newer, in `packs` order, once a scan has settled both
 * (`settled`, pack_live's keys; replaceLive), and on either before, as a push listed while a merge
 * ran sits before the merge's output. So none is dropped when every merged pack has none, and
 * every kept visible pack with some is settled and older than every merged pack: its overlap is
 * then with a pack older still. An old pack full of duplicates no longer denies every merge a cut.
 */
function mergedCut(
  packs: readonly PacksSql.Val[],
  merge: ReadonlySet<string>,
  settled: ReadonlySet<string>,
): PacksSql.Cut | null {
  const first = packs.findIndex((p) => merge.has(p.key));
  const cuts: PacksSql.Cut[] = [];
  for (const [i, p] of packs.entries()) {
    if (merge.has(p.key)) {
      if (p.cut === null || p.duplicates > 0) return null;
      cuts.push(p.cut);
    } else if (
      !p.hidden &&
      p.duplicates > 0 &&
      (i > first || !settled.has(p.key))
    )
      return null;
  }
  if (cuts.length === 0) return null;
  const heads = new Set(cuts.flatMap((c) => c.heads));
  const bottom = new Set(
    cuts.flatMap((c) => c.bottom).filter((b) => !heads.has(b)),
  );
  return { bottom: [...bottom], heads: [...heads] };
}

/**
 * A pack as the reclaim scan found it (pack_live): its bytes, those reachable that no older pack
 * holds (`live`), those nothing reaches (`unreachable`), and how many of its entries an older pack
 * holds (`duplicates`, exact). The bytes neither live nor unreachable are duplicated.
 */
type PackLive = {
  readonly key: string;
  readonly bytes: number;
  readonly live: number;
  /** Of `live`, the bytes only kept tips, drafts, decisions and the queue reach. */
  readonly hidden: number;
  readonly unreachable: number;
  readonly duplicates: number;
  /** Whether the pack is listed hidden. */
  readonly apart: boolean;
};

/** Duplicated bytes a repository keeps without a rewrite, at least: below it, a rewrite costs more than it frees. */
const RECLAIM_DUP_FLOOR = 64 * 2 ** 20;

/**
 * The pack the rewrite takes next (`key`), or none, and why either way (`why`, for the log and the
 * administrator's view). The gateway's packstore.ts reclaimPick; the rewrite is
 * reclaim-ops.ts's and the engine's reclaim.rs. `scanned` is pack_live for the packs still listed. In order:
 * 1. Any pack holding unreachable bytes, the most first, with no threshold: one byte of a
 *    pushed-away secret is reason enough, and unreachable bytes appear only after a deletion or a
 *    forced update. Frozen or not: a merge copies unreachable objects along.
 * 2. Any pack holding what it mayn't: a pack a clone is given holding what only kept roots reach (a
 *    deleted branch's commits), or a hidden pack holding what a ref reaches (one restored), the
 *    most first, with no threshold. Its rewrite splits the two.
 * 3. Any frozen pack (over `rMax / 2`) with duplicates, the most duplicated bytes first, with no
 *    threshold: a merge never takes it in, and while it overlaps an earlier pack every full clone
 *    goes to the engine instead of streaming.
 * 4. Duplicates in unfrozen packs, which merges also drop: a pack under half live, or the most
 *    duplicated pack once all the packs' duplicated bytes pass max(live / 8, RECLAIM_DUP_FLOOR).
 *    So what a repository stores converges to about 9/8 of what it holds, whatever its size; a
 *    bound from `rMax` alone would let a repository far smaller than it keep that much overlap.
 */
function reclaimPick(
  scanned: readonly PackLive[],
  rMax: number,
): { readonly key: string | undefined; readonly why: string } {
  const most = (
    ps: readonly PackLive[],
    by: (p: PackLive) => number,
  ): string | undefined =>
    ps.reduce<PackLive | undefined>(
      (a, p) => (by(p) > 0 && (a === undefined || by(p) > by(a)) ? p : a),
      undefined,
    )?.key;
  if (scanned.length === 0) return { key: undefined, why: "nothing scanned" };
  const garbage = most(scanned, (p) => p.unreachable);
  if (garbage !== undefined)
    return { key: garbage, why: "it holds unreachable bytes" };
  const misplaced = most(scanned, (p) =>
    p.apart ? p.live - p.hidden : p.hidden,
  );
  if (misplaced !== undefined)
    return {
      key: misplaced,
      why: "it holds what a clone may be given beside what it mayn't",
    };
  const dup = (p: PackLive): number =>
    Math.max(0, p.bytes - p.live - p.unreachable);
  const frozen = most(
    scanned.filter((p) => p.bytes > rMax / 2 && p.duplicates > 0),
    (p) => Math.max(dup(p), 1),
  );
  if (frozen !== undefined)
    return { key: frozen, why: "a frozen pack overlaps an older one" };
  const under = most(
    scanned.filter((p) => p.live * 2 < p.bytes),
    dup,
  );
  if (under !== undefined) return { key: under, why: "it is under half live" };
  const total = scanned.reduce((a, p) => a + dup(p), 0);
  const live = scanned.reduce((a, p) => a + p.live, 0);
  const threshold = Math.max(live / 8, RECLAIM_DUP_FLOOR);
  const over = total > threshold ? most(scanned, dup) : undefined;
  const say = `${String(total)} duplicated bytes of ${String(live)} live, threshold ${String(Math.round(threshold))}`;
  return over === undefined
    ? { key: undefined, why: `under threshold: ${say}` }
    : { key: over, why: `over threshold: ${say}` };
}

export type { PackLive, StreamPlan };
export {
  MAX_CLONE_PACKS,
  MAX_STREAM_PACKS,
  cloneDeclined,
  holdsUnreadable,
  isStray,
  RECLAIM_DUP_FLOOR,
  REPACK_MAX_BYTES,
  mergedCut,
  objectsOf,
  planClone,
  planStream,
  reclaimPick,
  reheadDeclined,
  repackPlan,
};
