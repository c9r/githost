// A clone's cover (program design/clone-cover.md, design/cover-base.md): when a full clone can't
// stream the live packs as they are (planClone: too many, a duplicate, a stray tip), it streams stored
// packs the engine built as Container jobs into R2, through concat: a base, a rest, and the packs
// listed since (planStream from the rest's heads). No clone builds a pack of its own.
//
// - The base: what the default branch reached as it was built (its ref and tip), with its pack index
//   beside it. Nothing another ref does touches it, since that ref still reaches all it holds: it's
//   dropped only when that ref moves away (selectLastReplaced, one index probe), on a removal
//   (dropAll), or when a newer base is ready. Building it is the whole history's work, so no clone
//   waits for one: a clone with no base has the engine build its pack, as before.
// - The rest: what the advertised refs reach beyond the base's tip, less what the base holds, so the
//   two are one pack with nothing twice. It's served under the rules a whole cover had: while every
//   pack it was built from is still live (the packs listed since were counted against them) and no
//   ref has moved away since its roots were read (it holds nothing no ref reaches: clone-carries.md).
//   A busy repository moves a ref away every few minutes; a rest is a fetch's work, so the clone after
//   one waits for the next, told so every few seconds (git-routes.ts, the line stream). A rest with no
//   base, where the default branch doesn't exist, is a whole cover, and no clone waits for it either.
//
// 1. ask: a full clone finds nothing it can stream. A base is asked for if none serves, else a rest
//    beyond it: recorded running, of its roots (the base: its tip; a rest: the advertised oids as
//    they are now), with the live keys and ref_log's seq, and packs/cover is sent. One of each kind
//    is built at a time, so a rest never waits behind a base, and a second clone waits on the first's.
// 2. packs/cover: its roots stored and its job started on EngineDomain, 2 calls. Its own slot, not
//    the pack jobs' one: a clone mustn't wait behind a reclaim's rewrite.
// 3. The report comes back on githost-pack-jobs as every job's does (jobs-ops recordReport finds
//    no pack job of its id and hands it here), and packs/cover-swap makes it the ready one of its
//    kind, the one before it garbage. Whoever waits on it is woken (wait). A rest grown past
//    REBASE_SHARE of its base since the first rest beside it (the base's floor, 0014), once the
//    default branch has moved past the base's tip, asks for a new base, built beside the one serving.
// 4. covered: a full clone streams [base, rest, ...since], or it's dropped, its key garbage, and the
//    next clone asks for another.
import type { CodeActions } from "@githost/engine/contract";
import {
  concatBytes,
  jobLost,
  MAX_STREAM_BYTES,
  type Job,
  type FlightPlan,
  type PackJobReport,
  type PartedPack,
} from "@githost/engine/contract";
import { PART0_BYTES, PARTS_MAX, PARTS_PLANNED } from "@githost/engine/flights";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import { lazyFor, packsFor } from "./readable-ops.ts";
import * as GitSql from "../git/git-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as CoverSql from "./cover-sql.ts";
import { JOB_DEADLINE_MS } from "./jobs.ts";
import * as PacksSql from "./packs-sql.ts";
import {
  holdsUnreadable,
  MAX_STREAM_PACKS,
  objectsOf,
  planStream,
  reheadDeclined,
} from "./plan.ts";
import type { StreamPlan } from "./plan.ts";
import * as ReclaimOps from "./reclaim-ops.ts";

/** packs/cover: start the cover job `jobId` that ask recorded. */
interface PacksCoverMessage {
  readonly type: "packs/cover";
  readonly jobId: string;
}

/** packs/cover-swap: the cover job `jobId`'s report, or its deadline. */
interface PacksCoverSwapMessage {
  readonly type: "packs/cover-swap";
  readonly jobId: string;
}

/**
 * packs/cover-reach: the ready rest of cover job `jobId` is suspended, a clone ref having moved away
 * from a tip it holds; the engine is asked whether the clone refs as they are now still reach each.
 */
interface PacksCoverReachMessage {
  readonly type: "packs/cover-reach";
  readonly jobId: string;
}

/**
 * Most tips one reach check asks about (one engine call each): moved away by more refs than this
 * since the rest's last check, it's dropped as it always was, and the next built.
 */
const MAX_REACH = 8;

/** Ended covers whose rows stay, for what the last ones say. */
const COVERS_KEPT = 8;

/**
 * A rest grown by this share of its base's bytes since the first rest beside it asks for a new base,
 * once the default branch has moved past the base's tip. Growth, not size: what a rest holds that the
 * default branch doesn't reach (other heads' history) a new base wouldn't hold either, so measured
 * whole it asked for the same base again after every rest (githost/program, 2026-12-16).
 */
const REBASE_SHARE = 0.1;

/** The least time between a base and the next one a rest asks for: a base costs a whole clone's build. */
const REBASE_AFTER_MS = 30 * 60_000;

/**
 * What a rest holds, and answers to: the branches and tags, what `git clone` asks for (its
 * ref-prefixes). Another ref (land.ts's queue refs, a pull's head, a review ref) moving or going
 * never drops it, and a clone that wants one is given the rest and the packs that stream from its
 * heads, or the engine's pack.
 */
const CLONE_PREFIXES: readonly string[] = ["refs/heads/", "refs/tags/"];

/**
 * The refs a re-headed whole cover answers to: every one, since it holds whatever any visible pack
 * does, which pull and review refs reach too (rev-auth). Wider than what's advertised (review refs
 * aren't), so it only ever checks more: a move away of one is checked against every advertised tip.
 */
const EVERY_REF: readonly string[] = [""];

/** The refs whose moves away `cover` must answer to. */
const prefixesOf = (cover: CoverSql.Cover): readonly string[] =>
  cover.reheaded ? EVERY_REF : CLONE_PREFIXES;

/** A roots line: an oid and a newline (reclaim's ROOT_LINE). */
const ROOT_LINE = 41;

/**
 * A whole cover's parts are its estimate over this many, so a stored cover is about 16 parts and a
 * concat beside it stays within MAX_CONCAT_GETS (program cover-flight.md): larger than a clone's
 * flight's, whose parts are planned for the follow alone.
 */
const COVER_PARTS = 16;

/** The least a whole cover's part is: the engine's own floor for a flight's (flight.rs part_size). */
const COVER_PART_MIN = 8 << 20;

/**
 * A whole cover's part size, for an estimate of `bytes` (the live packs it's built from): with no
 * cap, so a cover of any size is about COVER_PARTS parts, each past 64 MiB a multipart object
 * (flight-bounds.ts PIECE_BYTES).
 */
function coverPartSize(bytes: number): number {
  return Math.max(COVER_PART_MIN, Math.ceil(bytes / COVER_PARTS));
}

/** A cover that's ready: its count and length known. */
type Ready = CoverSql.Cover & {
  readonly objects: number;
  readonly bytes: number;
};

/** What a full clone streams instead of the live packs: the base, the rest, the packs listed since. */
interface Covered {
  /** None: the rest is a whole cover. */
  readonly base: Ready | undefined;
  /** None: the base alone, with the packs since, holds everything wanted (baseAlone). */
  readonly rest: Ready | undefined;
  readonly since: readonly PacksSql.Val[];
  /**
   * When the packs since don't stream from it: the engine builds what the wants reach beyond the
   * cover (`haves`, its heads and its base's tip), less what the covers `exclude` hold (their stored
   * indexes), and it's spliced after them (engine tail.rs). `since` is empty then.
   */
  readonly tail: Tail | undefined;
}

/** What a clone's tail is built beyond: the cover's heads, and the covers whose indexes it leaves out. */
interface Tail {
  readonly haves: readonly string[];
  readonly exclude: readonly string[];
}

const readyOf = (c: CoverSql.Cover | undefined): Ready | undefined =>
  c === undefined || c.objects === null || c.bytes === null
    ? undefined
    : { ...c, objects: c.objects, bytes: c.bytes };

/**
 * Whether a clone served `c` should also ask for the next cover, built while this one serves: once
 * its packs since are half of what a clone streams beside it, by count or by bytes. Asked only by a
 * clone refused, the next cover would make that clone wait for a build on a busy repository: here
 * it's asked while the old one still serves, and swaps in when ready (rev-eng: no clone waits on a
 * cover about to be replaced). Not after a rest that failed (reheadWhy's way): only a clone refused
 * asks again then, as before, so a rest that keeps failing can't keep its engine building. Nor within
 * RENEW_MIN_MS of the last rest's start: a rest that builds but can't serve (its packs since never
 * stream, a tail the engine can't build) is asked at most that often however many clones come.
 */
function renewDue(sql: SqlStorage, c: Covered, now: number): boolean {
  if (c.since.length === 0 && c.tail === undefined) return false;
  const stored =
    (c.base === undefined ? 0 : 1) + (c.rest === undefined ? 0 : 1);
  const bytes = c.since.reduce((n, p) => n + p.bytes, 0);
  if (
    c.tail === undefined &&
    c.since.length + stored < MAX_STREAM_PACKS / 2 &&
    bytes < MAX_STREAM_BYTES / 2
  )
    return false;
  const last = CoverSql.selectPrevious(sql, "rest", Number.MAX_SAFE_INTEGER);
  return (
    last === undefined ||
    (last.state !== "failed" && last.startedAt <= now - RENEW_MIN_MS)
  );
}

/** The least time between rests a serving cover's clones ask for (renewDue). */
const RENEW_MIN_MS = 5 * 60_000;

/**
 * The ready base, unless its ref has moved away since it was built: then it's dropped, with the rest
 * built on it. In the caller's transaction.
 */
function baseServing(sql: SqlStorage, now: number): Ready | undefined {
  const base = readyOf(CoverSql.selectCoverReady(sql, "base"));
  if (base === undefined) return undefined;
  const ref = base.ref ?? "";
  if (RefsSql.selectLastReplaced(sql, ref) <= base.logSeq) return base;
  drop(sql, base, `its ref moved away: ${ref}`, now);
  const rest = CoverSql.selectCoverReady(sql, "rest");
  if (rest?.baseId === base.id) drop(sql, rest, "its base was dropped", now);
  return undefined;
}

/**
 * The ready base and rest, and the live packs listed since, that together hold everything `wants`
 * reach, or undefined. A base whose ref has moved away is dropped here, as is a rest that a pack it
 * was built from has left, that a ref has moved away from since, or that isn't beside the base that
 * serves. Reads, and those writes, in the caller's transaction.
 */
function covered(
  sql: SqlStorage,
  packs: readonly PacksSql.Val[],
  wants: readonly string[],
  now: number,
): Covered | undefined {
  const base = baseServing(sql, now);
  const withRest = restCovered(sql, base, packs, wants, now);
  if (withRest !== undefined || base === undefined) return withRest;
  return baseAlone(sql, base, packs, wants);
}

/**
 * The base alone, with the packs listed since that stream from its tip, when they hold every want:
 * a repository whose other heads are all merged, or a clone in the moments before a rest is ready.
 * Never otherwise: a branch pushed before the base and not on its ref is in neither, and git would
 * be sent an incomplete pack. planStream honors the marks (no stray, hidden or duplicated pack).
 */
function baseAlone(
  sql: SqlStorage,
  base: Ready,
  packs: readonly PacksSql.Val[],
  wants: readonly string[],
): Covered | undefined {
  const tip = base.tip;
  if (tip === null) return undefined;
  if (wants.every((w) => w === tip))
    return { base, rest: undefined, since: [], tail: undefined };
  const stream = streamSince(sql, base, packs, wants, [tip]);
  // Never a tail here: beyond the base is every other head's history, the rest's work, not a push's.
  if (stream === undefined || stream.packs.length + 1 > MAX_STREAM_PACKS)
    return undefined;
  return { base, rest: undefined, since: stream.packs, tail: undefined };
}

/**
 * The cover with a tail the engine builds beyond `heads` (Covered's `tail`), when every cover it
 * streams has its index stored: a base, and a rest counted and built (cover.rs store_index). A whole
 * cover written as a flight, or re-headed from the stored packs, has none: undefined then, and the
 * clone goes on as before.
 */
function tailed(
  base: Ready | undefined,
  rest: Ready | undefined,
  heads: readonly string[],
): Covered | undefined {
  const stored = [base, rest].filter((s) => s !== undefined);
  if (stored.some((s) => s.parts !== null || s.reheaded)) return undefined;
  const haves = [
    ...new Set([...heads, ...(base?.tip == null ? [] : [base.tip])]),
  ];
  return {
    base,
    rest,
    since: [],
    tail: { haves, exclude: stored.map((s) => s.key) },
  };
}

/**
 * The packs listed since `cover` that stream from what it holds, for `wants` (planStream): from its
 * heads, and from the older tips of its refs that the packs since bottom on (a push builds on the
 * tip it fetched, seldom the very one the cover was asked at), each proven held from the ref log
 * (RefsSql.selectHeldTips), never guessed. Undefined, with why logged: none do.
 */
function streamSince(
  sql: SqlStorage,
  cover: Ready,
  packs: readonly PacksSql.Val[],
  wants: readonly string[],
  heads: readonly string[],
): StreamPlan | undefined {
  const built = new Set(cover.packs);
  const since = packs.filter((p) => !built.has(p.key));
  const head = new Set(heads);
  const bottoms = [
    ...new Set(
      since.flatMap((p) => p.cut?.bottom.filter((b) => !head.has(b)) ?? []),
    ),
  ];
  const held = RefsSql.selectHeldTips(sql, bottoms, cover.logSeq, heads);
  const stream = planStream(since, wants, [...heads, ...held]);
  if (stream === undefined)
    console.info(
      `packs: cover ${cover.key} not served: the ${String(since.length)} packs since don't stream from it (${whyNot(since, wants, new Set([...heads, ...held]))})`,
    );
  return stream;
}

/**
 * Why planStream found no stream: the first want, or bottom of a pack it chose, that no usable pack
 * since gives and the cover doesn't hold. Bounds aside: planStream's own.
 */
function whyNot(
  since: readonly PacksSql.Val[],
  wants: readonly string[],
  holds: ReadonlySet<string>,
): string {
  const byHead = new Map(
    since.flatMap((p) => (p.cut?.heads ?? []).map((h) => [h, p] as const)),
  );
  const seen = new Set<string>();
  const queue: { readonly oid: string; readonly of?: string }[] = wants
    .filter((w) => !holds.has(w))
    .map((oid) => ({ oid }));
  for (let w = queue.pop(); w !== undefined; w = queue.pop()) {
    if (seen.has(w.oid)) continue;
    seen.add(w.oid);
    const p = byHead.get(w.oid);
    const what =
      w.of === undefined ? `want ${w.oid}` : `${w.oid}, a bottom of ${w.of},`;
    if (p === undefined)
      return w.of === undefined
        ? `${what} heads no pack since`
        : `${what} is neither its head nor a tip the ref log proves it holds`;
    const unusable = p.hidden
      ? "is hidden"
      : holdsUnreadable(p)
        ? `holds what a reader mayn't be given (${p.stray?.slice(0, 3).join(", ") ?? "?"})`
        : p.duplicates > 0
          ? "holds duplicates"
          : undefined;
    if (unusable !== undefined)
      return `${what} heads ${p.key}, which ${unusable}`;
    queue.push(
      ...(p.cut?.bottom ?? [])
        .filter((b) => !holds.has(b))
        .map((oid) => ({ oid, of: p.key })),
    );
  }
  return "more than a stream's bounds";
}

/** The ready rest beside `base`, and the packs since it, when they hold every want (covered). */
function restCovered(
  sql: SqlStorage,
  base: Ready | undefined,
  packs: readonly PacksSql.Val[],
  wants: readonly string[],
  now: number,
): Covered | undefined {
  const cover = readyOf(CoverSql.selectCoverReady(sql, "rest"));
  if (cover === undefined) return undefined;
  if (cover.baseId !== (base?.id ?? null)) {
    // Built on a base that's gone, or a whole cover now a base serves: a rest beside it is seconds.
    drop(
      sql,
      cover,
      base === undefined ? "its base was dropped" : "a newer base serves",
      now,
    );
    return undefined;
  }
  const gone = sourceLost(cover, packs);
  const moved =
    gone === undefined
      ? RefsSql.movedAwaySince(
          sql,
          checkedThrough(cover),
          prefixesOf(cover),
          keptCounts(cover),
        )
      : undefined;
  // Suspended while its reach check runs (refsMoved): never served unsure, and not dropped either.
  if (gone === undefined && moved !== undefined && cover.checkingSeq !== null)
    return undefined;
  if (gone !== undefined || moved !== undefined) {
    drop(
      sql,
      cover,
      gone !== undefined
        ? gone
        : `a ref moved away from what it holds: ${moved?.ref ?? "?"} ${moved?.how ?? "moved"}`,
      now,
    );
    return undefined;
  }
  const heads = CoverSql.selectCoverHeads(sql, cover.id);
  const held = new Set(heads);
  if (wants.every((w) => held.has(w)))
    return { base, rest: cover, since: [], tail: undefined };
  // When none stream, a tail the engine builds beyond it (tailed): say why (streamSince).
  const stream = streamSince(sql, cover, packs, wants, heads);
  if (stream === undefined) return tailed(base, cover, heads);
  const stored = base === undefined ? 1 : 2;
  if (stream.packs.length + stored > MAX_STREAM_PACKS) {
    console.info(
      `packs: cover ${cover.key} not served with its packs since: ${String(stream.packs.length)} of them, more than a clone streams beside it`,
    );
    return tailed(base, cover, heads);
  }
  return { base, rest: cover, since: stream.packs, tail: undefined };
}

/**
 * Why `cover` no longer holds what it did when asked for, as far as its packs say: one it was built
 * from left the list, or, re-headed, one it copied is hidden now (a removal's: what only unadvertised
 * refs reach, perhaps a secret), which drops it, never suspends it (rev-auth). Undefined: neither.
 */
function sourceLost(
  cover: CoverSql.Cover,
  packs: readonly PacksSql.Val[],
): string | undefined {
  const listed = new Map(packs.map((p) => [p.key, p]));
  for (const k of cover.packs) {
    const p = listed.get(k);
    if (p === undefined) return `a pack it was built from (${k}) left the list`;
    if (cover.reheaded && p.hidden)
      return `a pack it was re-headed from (${k}) is hidden`;
  }
  return undefined;
}

/** A cover's concat plan: the grant, the keys, the summed count and the length. */
async function concatOf(
  context: Repo.Context,
  forId: number | null,
  packs: readonly PacksSql.Val[],
  c: Covered,
): Promise<{
  readonly concat: Awaited<ReturnType<typeof grantFor>> & {
    packs: (string | PartedPack)[];
    objects: number;
  };
  readonly bytes: number;
}> {
  // Covers aren't live packs: lent to this grant beside them, as a fork head's keys are. A whole
  // cover built as a flight is read part by part (its key is its parts' prefix).
  const stored = [c.base, c.rest].filter((s) => s !== undefined);
  const keys = stored.map((s) => s.key);
  const granted = await grantFor(context, "fetch", forId, packs, keys);
  const entry = (s: Ready): string | PartedPack =>
    s.parts === null
      ? s.key
      : { prefix: s.key, parts: s.parts, total: s.bytes };
  return {
    concat: {
      ...granted,
      packs: [...stored.map(entry), ...c.since.map((p) => p.key)],
      objects: stored.reduce((n, s) => n + s.objects, 0) + objectsOf(c.since),
    },
    bytes: concatBytes([
      ...stored.map((s) => s.bytes),
      ...c.since.map((p) => p.bytes),
    ]),
  };
}

/**
 * A cover asked for: its job, and whether a clone may wait for it (a rest beside a base, or a whole
 * cover built as a flight, which it follows as it's written: `flight`, its parts' prefix and size).
 */
interface Asked {
  readonly jobId: string;
  readonly waits: boolean;
  readonly flight: CoverFlight | undefined;
}

/** A whole cover built as a flight: its parts at `<prefix>/<n>`, each after part 0 `size` bytes. */
interface CoverFlight {
  readonly prefix: string;
  readonly size: number;
}

/**
 * The plan a clone follows a whole cover's flight by, as the engine builds it (cover.rs flown):
 * flight::begin names it by the SHA-256 of `<prefix>\nr2`, and cuts it as every flight's.
 */
async function flightPlan(flight: CoverFlight): Promise<FlightPlan> {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${flight.prefix}\nr2`),
  );
  return {
    hash: [...new Uint8Array(d)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(""),
    part0: PART0_BYTES,
    size: flight.size,
    count: PARTS_PLANNED,
  };
}

/** What a clone may do with `cover`, asked for: wait beside `base`, or follow its flight. */
function askedOf(cover: CoverSql.Cover, base: Ready | undefined): Asked {
  const flight =
    cover.flightSize === null
      ? undefined
      : { prefix: cover.key, size: cover.flightSize };
  return {
    jobId: cover.jobId,
    waits: flight !== undefined || base !== undefined,
    flight,
  };
}

/**
 * What a full clone that found nothing to stream asks for: with no base serving, a whole cover built
 * as a flight, which every clone in its build follows (program cover-flight.md), and a base once one
 * is ready (swap); with a base, a rest beside it. The one of that kind being built, or a new one of
 * the refs as they are now. → its job, or undefined when there's nothing to cover (no packs, no
 * refs) or the repository is being deleted. One transaction, no call.
 */
function ask(
  context: Repo.Context,
  now: number,
  wants: readonly string[],
): Asked | undefined {
  return context.storage.transactionSync(() => {
    const asked = askIn(context, now);
    if (asked?.flight === undefined) return asked;
    // A whole cover is the whole answer only to a clone whose wants are all its heads (no packs
    // since are followed beside it): another, whose refs moved as it was asked, has the engine's.
    const cover = CoverSql.selectCoverByJob(context.sql, asked.jobId);
    // Nor to any clone once a clone ref has moved away since its roots were read (rev-auth): it may
    // hold what no ref reaches now. Checked at its swap (suspend), as a ready rest is; clones already
    // following it started before the move, as any clone in progress did.
    if (
      cover === undefined ||
      RefsSql.movedAwaySince(
        context.sql,
        cover.logSeq,
        prefixesOf(cover),
        keptCounts(cover),
      ) !== undefined
    )
      return { jobId: asked.jobId, waits: false, flight: undefined };
    const heads = new Set(CoverSql.selectCoverHeads(context.sql, cover.id));
    return wants.every((w) => heads.has(w))
      ? asked
      : { jobId: asked.jobId, waits: false, flight: undefined };
  });
}

/** ask, in the caller's transaction. */
function askIn(context: Repo.Context, now: number): Asked | undefined {
  const { sql, entity } = context;
  if (entity.state !== "live") return undefined;
  const packs = PacksSql.select(sql);
  if (packs.length === 0) return undefined;
  const base = baseServing(sql, now);
  // Suspended while its reach check runs: waited on as a build is, and nothing built meanwhile. A
  // whole cover too, once stored: its check is a few engine calls, never a build.
  const held = CoverSql.selectCoverReady(sql, "rest");
  if (
    held !== undefined &&
    held.checkingSeq !== null &&
    held.baseId === (base?.id ?? null)
  )
    return { jobId: held.jobId, waits: true, flight: undefined };
  const building = live(sql, "rest", now);
  if (building !== undefined && building.baseId === (base?.id ?? null))
    return askedOf(building, base);
  // Being built beside a base that no longer serves: its slot is the new one's.
  if (building !== undefined) fail(sql, building, "its base was dropped", now);
  // A whole cover is ready and didn't serve this clone (too many packs since it): the base, whose
  // rests stream beside it, rather than another whole history's build. None, with no default branch.
  if (
    base === undefined &&
    CoverSql.selectCoverReady(sql, "rest") !== undefined
  ) {
    const jobId = askBase(context, packs, now);
    if (jobId !== undefined) return { jobId, waits: false, flight: undefined };
  }
  const heads = [
    ...new Set(
      GitSql.selectAdvertised(sql, entity.repoId, CLONE_PREFIXES, false).map(
        (r) => r.oid,
      ),
    ),
  ];
  if (heads.length === 0) return undefined;
  // With no base, a whole cover: re-headed from the visible packs when they're clean, so its first
  // byte waits for their indexes rather than a count of every object (program cover-flight.md).
  const declined = base === undefined ? reheadWhy(sql, packs) : "a base serves";
  const visible = packs.filter((p) => !p.hidden);
  const reheaded = declined === undefined;
  if (base === undefined && declined !== undefined)
    console.info(`packs: whole cover counted, not re-headed: ${declined}`);
  const flightSize =
    base === undefined
      ? coverPartSize(
          (reheaded ? visible : packsFor(context, heads, packs)).reduce(
            (n, p) => n + p.bytes,
            0,
          ),
        )
      : null;
  const cover = insert(context, reheaded ? visible : packs, now, heads, {
    kind: "rest",
    ref: null,
    tip: null,
    baseId: base?.id ?? null,
    flightSize,
    reheaded,
  });
  return askedOf(cover, base);
}

/**
 * Why the next whole cover isn't re-headed (plan.ts reheadDeclined), or undefined. Nor after a
 * re-head that failed, so a cover the engine can't re-head (an index missing from R2) is counted
 * next rather than failing again on every clone.
 */
function reheadWhy(
  sql: SqlStorage,
  packs: readonly PacksSql.Val[],
): string | undefined {
  const last = CoverSql.selectPrevious(sql, "rest", Number.MAX_SAFE_INTEGER);
  if (last?.reheaded === true && last.state === "failed")
    return `the last re-head failed: ${last.error ?? "?"}`;
  return reheadDeclined(packs);
}

/**
 * Refs were written, in the write's transaction (RefsOps.applyRefs). A ready base that its ref moved
 * away from since it was built is dropped now, and the next asked for at once: the clone after finds
 * it built or building, instead of paying for it. A ready rest that a clone ref moved away from (a
 * queue ref, or for a re-headed one a deletion or forced update too, keptCounts: what it holds may be
 * no one's to clone) is suspended, and
 * the engine asked whether the refs as they are now still reach each tip that moved away (reach):
 * a branch deleted once it landed leaves nothing unreachable, and the rest serves again. Moved away
 * by more refs than one check asks about, it's dropped as before. A fast-forward drops nothing: the
 * packs it lists stream beside the rest (covered's `since`).
 */
function refsMoved(context: Repo.Context, now: number): void {
  const { sql } = context;
  const hadBase = CoverSql.selectCoverReady(sql, "base") !== undefined;
  let dropped = hadBase && baseServing(sql, now) === undefined;
  const rest = CoverSql.selectCoverReady(sql, "rest");
  // Already suspended: its check, once it ends, looks again at what moved meanwhile.
  if (rest !== undefined && rest.checkingSeq === null)
    dropped = suspend(context, rest, now) || dropped;
  if (dropped) askIn(context, now);
}

/**
 * Whether a ref's move away from a kept tip (a deletion, a forced update) counts against `cover`.
 * Not for one counted from the refs: what it holds past them, a kept tip reaches, and a reader it
 * serves (no `readable` limit, nothing lent: the clone path) may read that by id (98, plan.ts
 * holdsUnreadable), so it serves on; a kept tip taken out for good drops every cover at once
 * (ReclaimOps.noteExpired), as a removal does. A re-headed one, the stored packs as they were,
 * answers to every move away (rev-auth: no unadvertised ref vouches for it).
 */
function keptCounts(cover: CoverSql.Cover): boolean {
  return cover.reheaded;
}

/** The last ref_log row the rest `cover` holds against: built after it, or checked through it. */
function checkedThrough(cover: CoverSql.Cover): number {
  return Math.max(cover.logSeq, cover.clearedSeq ?? 0);
}

/**
 * The ready rest `rest`, not suspended, against the clone refs moved away since it was last checked:
 * suspended, with its reach check asked for, when there are some and at most MAX_REACH; dropped when
 * there are more. → whether it was dropped. In the caller's transaction.
 */
function suspend(
  context: Repo.Context,
  rest: CoverSql.Cover,
  now: number,
): boolean {
  const { sql } = context;
  const rows = RefsSql.movedAwayRows(
    sql,
    checkedThrough(rest),
    prefixesOf(rest),
    MAX_REACH + 1,
    keptCounts(rest),
  );
  const [first] = rows;
  const last = rows.at(-1);
  if (first === undefined || last === undefined) return false;
  if (rows.length > MAX_REACH) {
    drop(
      sql,
      rest,
      `a ref moved away from what it holds: ${first.ref} ${first.how}, among more than ${String(MAX_REACH)} to check`,
      now,
    );
    return true;
  }
  CoverSql.setChecking(sql, rest.id, last.seq);
  QueueSql.enqueue<PacksCoverReachMessage>(
    sql,
    { type: "packs/cover-reach", jobId: rest.jobId },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
  return false;
}

/**
 * packs/cover-reach: whether the clone refs as they are now still reach every tip a clone ref moved
 * away from since the suspended rest was last checked, through the row its check covers. One engine
 * `reach` each (at most MAX_REACH), under a code grant. Every one reached: nothing the rest holds is
 * unreachable, by transitivity whatever moved later (each later move away is checked in its turn),
 * and it serves again, or is checked again for what moved meanwhile. One not reached, or the engine
 * unable to say (an error, its walk's caps): dropped as a move away always dropped it, and the next
 * asked for. Whoever waits on it is woken. Never throws.
 */
async function reach(
  context: Repo.Context,
  message: PacksCoverReachMessage,
): Promise<void> {
  const { sql } = context;
  const asked = context.storage.transactionSync(() => {
    const rest = CoverSql.selectCoverByJob(sql, message.jobId);
    if (rest?.state !== "ready" || rest.checkingSeq === null) return undefined;
    const through = rest.checkingSeq;
    const rows = RefsSql.movedAwayRows(
      sql,
      checkedThrough(rest),
      prefixesOf(rest),
      MAX_REACH,
      keptCounts(rest),
    ).filter((r) => r.seq <= through);
    // Re-headed, what the advertised refs reach (rev-auth): no unadvertised ref vouches for anything.
    // Nor a pull's head, read from the pulls table, which moves or is let go with no ref write, so
    // no ref_log row would ever ask again (plat-mainfix's 97, the same subset).
    const tips = [
      ...new Set(
        GitSql.selectAdvertised(
          sql,
          context.entity.repoId,
          rest.reheaded ? undefined : CLONE_PREFIXES,
          false,
        )
          .filter((r) => !r.name.startsWith("refs/pull/"))
          .map((r) => r.oid),
      ),
    ];
    return { rows, tips, through, packs: PacksSql.select(sql) };
  });
  if (asked === undefined) return;
  let unreached: string | undefined;
  let checked = 0;
  const started = Date.now();
  try {
    const granted = {
      ...(await grantFor(context, "code", null, asked.packs)),
      lazy: lazyFor(context, asked.packs),
    };
    for (const row of asked.rows) {
      const r = await context.ports.engine.code<CodeActions["reach"]["answer"]>(
        granted,
        "reach",
        { oid: row.old, tips: asked.tips },
      );
      checked += 1;
      if (!r.ok || !r.value.known) {
        unreached = `${row.ref} ${row.how}, ${r.ok ? "its tip reached by no clone ref" : `and the engine couldn't say: ${r.message}`}`;
        break;
      }
    }
  } catch (error) {
    unreached = `and the engine couldn't say: ${error instanceof Error ? error.message : String(error)}`;
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const outcome = context.storage.transactionSync((): string => {
    const rest = CoverSql.selectCoverByJob(sql, message.jobId);
    if (rest?.state !== "ready" || rest.checkingSeq === null)
      return "ended meanwhile";
    const now = Date.now();
    if (unreached !== undefined) {
      drop(sql, rest, `a ref moved away from what it holds: ${unreached}`, now);
      askIn(context, now);
      return `dropped: ${unreached}`;
    }
    CoverSql.setCleared(sql, rest.id, asked.through);
    CoverSql.setChecking(sql, rest.id, undefined);
    // What moved away while it was checked: its turn now.
    const after = CoverSql.selectCoverByJob(sql, message.jobId);
    if (after === undefined) return "served again";
    if (suspend(context, after, now)) {
      askIn(context, now);
      return "dropped: more moved away meanwhile";
    }
    return CoverSql.selectCoverByJob(sql, message.jobId)?.checkingSeq === null
      ? "served again"
      : "checked again for what moved meanwhile";
  });
  // How long the checks take on a real repository: the seconds span every engine call.
  console.info(
    `packs: cover ${message.jobId} reach: ${String(checked)} checked in ${seconds} s, ${outcome}`,
  );
  wake(message.jobId);
}

/**
 * A base of the default branch as it is now: the one being built, or a new one. → its job, or
 * undefined when the default branch doesn't exist. In the caller's transaction.
 */
function askBase(
  context: Repo.Context,
  packs: readonly PacksSql.Val[],
  now: number,
): string | undefined {
  const building = live(context.sql, "base", now);
  if (building !== undefined) return building.jobId;
  const ref = "refs/heads/" + context.entity.defaultBranch;
  const tip = RefsSql.select(context.sql, ref)?.oid;
  if (tip === undefined) return undefined;
  return insert(context, packs, now, [tip], {
    kind: "base",
    ref,
    tip,
    baseId: null,
    flightSize: null,
    reheaded: false,
  }).jobId;
}

/** The `kind` being built, unless it's past its deadline with no swap (its packs/cover-swap lost): failed then. */
function live(
  sql: SqlStorage,
  kind: CoverSql.CoverKind,
  now: number,
): CoverSql.Cover | undefined {
  const building = CoverSql.selectCoverBuilding(sql, kind);
  if (building === undefined || now < building.deadline) return building;
  fail(sql, building, "no report by its deadline", now);
  return undefined;
}

/**
 * A cover recorded running, of `heads`, and its start and deadline queued. Built as a flight
 * (`flightSize`), its key is its parts' prefix, `<repo>/cover-<ms>-<uuid>`; else its pack's. → it.
 */
function insert(
  context: Repo.Context,
  packs: readonly PacksSql.Val[],
  now: number,
  heads: readonly string[],
  part: {
    readonly kind: CoverSql.CoverKind;
    readonly ref: string | null;
    readonly tip: string | null;
    readonly baseId: number | null;
    readonly flightSize: number | null;
    readonly reheaded: boolean;
  },
): CoverSql.Cover {
  const { sql, entity } = context;
  const jobId = crypto.randomUUID();
  const name = `${storageKey(entity.repoId)}/cover-${String(now)}-${crypto.randomUUID()}`;
  CoverSql.insertCover(
    sql,
    {
      jobId,
      ...part,
      key: part.flightSize === null ? name + ".pack" : name,
      packs: packs.map((p) => p.key),
      logSeq: RefsSql.selectLogSeq(sql),
      startedAt: now,
      deadline: now + JOB_DEADLINE_MS,
    },
    heads,
  );
  QueueSql.enqueue<PacksCoverMessage>(
    sql,
    { type: "packs/cover", jobId },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
  QueueSql.enqueue<PacksCoverSwapMessage>(
    sql,
    { type: "packs/cover-swap", jobId },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now + JOB_DEADLINE_MS },
  );
  const cover = CoverSql.selectCoverByJob(sql, jobId);
  if (cover === undefined) throw new Error(`cover ${jobId} wasn't recorded`);
  return cover;
}

/**
 * packs/cover: the cover's roots stored and its job started on EngineDomain, 2 calls. Never throws:
 * a start that fails ends the cover failed, and whoever waits is told.
 */
async function start(
  context: Repo.Context,
  message: PacksCoverMessage,
): Promise<void> {
  const { sql } = context;
  const now = Date.now();
  const started = context.storage.transactionSync(() => {
    const cover = CoverSql.selectCoverByJob(sql, message.jobId);
    if (cover?.state !== "running") return undefined;
    const heads = CoverSql.selectCoverHeads(sql, cover.id);
    if (heads.length > ReclaimOps.MAX_ROOTS) {
      fail(
        sql,
        cover,
        `${String(heads.length)} refs, more than a job takes`,
        now,
      );
      return undefined;
    }
    // A rest is built beyond its base, which must still be the one ready.
    const base =
      cover.baseId === null
        ? undefined
        : CoverSql.selectCoverReady(sql, "base");
    if (cover.baseId !== null && base?.id !== cover.baseId) {
      fail(sql, cover, "its base was dropped before it started", now);
      return undefined;
    }
    const rootsKey = `${storageKey(context.entity.repoId)}/${String(now)}-${crypto.randomUUID()}.roots`;
    PacksSql.insertGarbage(
      sql,
      rootsKey,
      "a job's roots",
      now + JOB_DEADLINE_MS,
    );
    // Re-headed, the packs it copies, as they're listed now: one gone or hidden since the ask fails
    // it, and the next clone asks again.
    const listed = new Map(
      cover.reheaded ? PacksSql.select(sql).map((p) => [p.key, p]) : [],
    );
    const sources = cover.reheaded ? cover.packs.map((k) => listed.get(k)) : [];
    const usable = sources.filter(
      (p): p is PacksSql.Val => p !== undefined && !p.hidden,
    );
    if (usable.length !== sources.length) {
      fail(
        sql,
        cover,
        "a pack it was to be re-headed from left the list or was hidden",
        now,
      );
      return undefined;
    }
    // Built as a flight, its parts are its key's; the job's own key is where a pack of it would be.
    const job: Job = {
      kind: "cover",
      rootsKey,
      key: cover.flightSize === null ? cover.key : cover.key + ".pack",
      ...(cover.flightSize === null
        ? {}
        : {
            flight: {
              prefix: cover.key,
              size: cover.flightSize,
              ...(cover.reheaded
                ? {
                    sources: usable.map((p) => ({
                      key: p.key,
                      bytes: p.bytes,
                    })),
                  }
                : {}),
            },
          }),
      ...(cover.kind === "base" ? { index: true as const } : {}),
      ...(base?.tip == null
        ? {}
        : { beyond: { key: base.key, tip: base.tip } }),
    };
    // Not the hidden packs, unless a head may reach into one (readable-ops.ts packsFor). Re-headed,
    // exactly the packs it copies.
    return {
      cover,
      heads,
      job,
      packs: cover.reheaded ? usable : packsFor(context, heads),
    };
  });
  if (started === undefined) {
    wake(message.jobId);
    return;
  }
  const { cover, heads, job, packs } = started;
  try {
    const granted = await grantFor(context, "job", null, packs);
    await context.ports.engine.putRoots(
      granted,
      job.rootsKey,
      new Blob([heads.map((h) => h + "\n").join("")]).stream(),
      heads.length * ROOT_LINE,
    );
    const accepted = await context.ports.engine.startJob({
      ...granted,
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: cover.jobId,
      job,
    });
    context.storage.transactionSync(() => {
      PacksSql.dropForgotten(sql, accepted.forgotten);
    });
  } catch (error) {
    context.storage.transactionSync(() => {
      const now2 = Date.now();
      const again = CoverSql.selectCoverByJob(sql, cover.jobId);
      if (again?.state === "running")
        fail(
          sql,
          again,
          "not started: " +
            (error instanceof Error ? error.message : String(error)),
          now2,
        );
    });
    wake(cover.jobId);
  }
}

/**
 * A job report that names no pack job: the cover's, kept for its swap. → its state as a pack job's
 * would read, or undefined for a job that's neither. In the caller's transaction (jobs-ops
 * recordReport).
 */
function recordReport(
  sql: SqlStorage,
  jobId: string,
  report: PackJobReport,
): PacksSql.JobState | undefined {
  const cover = CoverSql.selectCoverByJob(sql, jobId);
  if (cover === undefined) return undefined;
  if (report.kind !== "cover")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `job ${jobId} is a cover, not a ${report.kind}`,
    });
  if (!CoverSql.reportCover(sql, jobId, JSON.stringify(report.result)))
    return jobState(cover.state);
  QueueSql.enqueue<PacksCoverSwapMessage>(
    sql,
    { type: "packs/cover-swap", jobId },
    { priority: Queue.PRIORITY_FOREGROUND },
  );
  return "reported";
}

/** A cover's state as a pack job's reads (the report route's answer). */
function jobState(state: CoverSql.CoverState): PacksSql.JobState {
  return state === "ready"
    ? "swapped"
    : state === "running" || state === "reported"
      ? state
      : "refused";
}

/**
 * packs/cover-swap: a reported cover becomes the ready one (the one before it garbage), or fails;
 * one still running past its deadline fails. Whoever waits on it is woken. One transaction.
 */
function swap(context: Repo.Context, message: PacksCoverSwapMessage): void {
  const { sql } = context;
  const ended = context.storage.transactionSync((): boolean => {
    const now = Date.now();
    const cover = CoverSql.selectCoverByJob(sql, message.jobId);
    if (cover === undefined) return false;
    if (cover.state === "running") {
      if (now < cover.deadline) return false;
      fail(sql, cover, "no report by its deadline", now);
      return true;
    }
    if (cover.state !== "reported") return false;
    const result = resultOf(cover.result);
    if (typeof result === "string") {
      fail(sql, cover, result, now);
      // The engine lost it (a restart, a deploy): asked for again at once, rather than when the
      // next clone finds none and goes to the engine. Once: a second loss in a row waits for that
      // clone, so a cover that kills its engine isn't built again and again.
      const before = CoverSql.selectPrevious(sql, cover.kind, cover.id);
      if (
        jobLost(result) &&
        !(before?.state === "failed" && jobLost(before.error ?? ""))
      )
        askIn(context, now);
      return true;
    }
    if (result.key !== cover.key) {
      fail(sql, cover, `the engine stored ${result.key}`, now);
      PacksSql.insertGarbage(sql, result.key, "a cover stored elsewhere", now);
      return true;
    }
    if (context.entity.state !== "live") {
      fail(sql, cover, "the repository is being deleted", now);
      return true;
    }
    const base = baseServing(sql, now);
    if (cover.baseId !== null && base?.id !== cover.baseId) {
      fail(sql, cover, "its base was dropped while it was built", now);
      return true;
    }
    if (cover.kind === "base" && cover.ref !== null) {
      // Its ref moved away while it was built: it may hold what no ref reaches.
      if (RefsSql.selectLastReplaced(sql, cover.ref) > cover.logSeq) {
        fail(sql, cover, `its ref moved away: ${cover.ref}`, now);
        return true;
      }
    }
    // Re-headed, a pack it copied hidden or gone while it was built: it may hold what was removed.
    const lost = cover.reheaded
      ? sourceLost(cover, PacksSql.select(sql))
      : undefined;
    if (lost !== undefined) {
      fail(sql, cover, lost, now);
      return true;
    }
    const before = CoverSql.selectCoverReady(sql, cover.kind);
    if (before !== undefined)
      drop(sql, before, `a newer ${cover.kind} is ready`, now);
    CoverSql.setCoverReady(
      sql,
      cover.id,
      result.objects,
      result.bytes,
      result.parted?.parts ?? null,
    );
    CoverSql.pruneCovers(sql, COVERS_KEPT);
    // A ref moved away while the rest was built: it may hold what no ref reaches, so it serves only
    // once the refs as they are now are found to reach every tip that moved away (suspend, packs/
    // cover-reach), as a ready rest does; past MAX_REACH it's dropped and the next asked for. So a
    // repository whose branches are deleted all the time (githost's) still finishes a whole cover.
    const ready = CoverSql.selectCoverByJob(sql, cover.jobId);
    if (
      cover.kind === "rest" &&
      ready !== undefined &&
      suspend(context, ready, now)
    ) {
      askIn(context, now);
      return true;
    }
    // A base asks for its rest at once, rather than when the next clone finds none: the window
    // in which clones go to the engine is then the base's build and the rest's, back to back.
    if (cover.kind === "base") askIn(context, now);
    // A whole cover, the first thing a clone streams after a rewrite or on a new repository, asks
    // for the base next, whose rests are a fetch's work where a whole cover is a clone's.
    if (cover.kind === "rest" && cover.baseId === null)
      askBase(context, PacksSql.select(sql), now);
    console.info(
      `packs: r${String(context.entity.repoId)} cover ${cover.kind} ready: ${String(result.objects)} objects, ${String(result.bytes)} bytes, in ${String(now - cover.startedAt)} ms${result.ms === undefined ? "" : ` (${result.ms})`}`,
    );
    // The default branch has moved on past the base, the rest has grown by the share since the first
    // one beside it, and the base is REBASE_AFTER_MS old: a new base, beside the one serving.
    if (cover.kind === "rest" && base !== undefined) {
      if (base.restFloor === null)
        CoverSql.setRestFloor(sql, base.id, result.bytes);
      if (rebaseDue(sql, base, result.bytes, now))
        askBase(context, PacksSql.select(sql), now);
    }
    return true;
  });
  if (ended) wake(message.jobId);
}

/**
 * Whether a rest of `bytes` beside `base` asks for a new base: the default branch has moved past the
 * base's tip (a base at the same tip would hold the same), the rest has grown past REBASE_SHARE of
 * the base since its floor (none yet: this rest is the floor), and the base is older than
 * REBASE_AFTER_MS, the rate limit: a rest held by other heads stays its size whatever the base, so
 * measured whole it asked the same base again after every rest (githost/program, 2026-12-16, 11 GiB in
 * 40 minutes). Other heads' growth past the floor still asks one, but not again: the next base's
 * first rest is its floor, so it's bound by real pushes, never a loop.
 */
function rebaseDue(
  sql: SqlStorage,
  base: Ready,
  bytes: number,
  now: number,
): boolean {
  if (base.restFloor === null || base.ref === null) return false;
  if (now - base.startedAt <= REBASE_AFTER_MS) return false;
  const tip = RefsSql.select(sql, base.ref)?.oid;
  if (tip === undefined || tip === base.tip) return false;
  return bytes - base.restFloor > base.bytes * REBASE_SHARE;
}

/** A cover's answer: what it holds, and the engine's account of its time, when it gave one. */
interface Reported {
  readonly key: string;
  readonly objects: number;
  readonly bytes: number;
  /** Built as a flight: its parts. */
  readonly parted: PartedPack | undefined;
  /** Filling packs, waiting for the gate, building: the engine's stderr isn't kept, so said here. */
  readonly ms: string | undefined;
}

/** The engine's `ms` as a log's words, if it's the `{fill, wait, build}` it sends. */
function timingsOf(ms: unknown): string | undefined {
  if (typeof ms !== "object" || ms === null) return undefined;
  const parts = ["fill", "wait", "build"].map((k) => {
    const v: unknown = Reflect.get(ms, k);
    return typeof v === "number" ? `${k} ${String(v)} ms` : undefined;
  });
  return parts.every((p) => p !== undefined) ? parts.join(", ") : undefined;
}

/** A cover's report as kept: its answer, or why it failed. */
function resultOf(kept: string | null): Reported | string {
  let r: unknown;
  try {
    r = JSON.parse(kept ?? "null");
  } catch {
    return "its report isn't JSON";
  }
  if (typeof r !== "object" || r === null) return "no report";
  const ok: unknown = Reflect.get(r, "ok");
  if (ok === false) {
    const error: unknown = Reflect.get(r, "error");
    return "engine: " + (typeof error === "string" ? error : "failed");
  }
  const value: unknown = Reflect.get(r, "value");
  if (
    Reflect.get(r, "kind") !== "cover" ||
    typeof value !== "object" ||
    value === null
  )
    return "its report isn't a cover's";
  const key: unknown = Reflect.get(value, "key");
  const objects: unknown = Reflect.get(value, "objects");
  const bytes: unknown = Reflect.get(value, "bytes");
  if (!(
    typeof key === "string" &&
    typeof objects === "number" &&
    Number.isSafeInteger(objects) &&
    typeof bytes === "number" &&
    Number.isSafeInteger(bytes)
  ))
    return "its report doesn't count its objects and bytes";
  const parted = partedOf(Reflect.get(value, "parted"), key, bytes);
  if (typeof parted === "string") return parted;
  return {
    key,
    objects,
    bytes,
    parted,
    ms: timingsOf(Reflect.get(value, "ms")),
  };
}

/** A report's `parted`, checked against its key and length: absent, or its parts, or why not. */
function partedOf(
  v: unknown,
  key: string,
  bytes: number,
): PartedPack | undefined | string {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null) return "its parts aren't an object";
  const prefix: unknown = Reflect.get(v, "prefix");
  const parts: unknown = Reflect.get(v, "parts");
  const total: unknown = Reflect.get(v, "total");
  return prefix === key &&
    typeof parts === "number" &&
    Number.isSafeInteger(parts) &&
    parts > 0 &&
    parts <= PARTS_MAX &&
    total === bytes
    ? { prefix, parts, total }
    : "its parts don't match its key and length";
}

/**
 * What `cover` stored is garbage: its pack, or built as a flight, each of its parts (every part a
 * flight may have, when it never said how many). In the caller's transaction.
 */
function garbage(
  sql: SqlStorage,
  cover: CoverSql.Cover,
  why: string,
  now: number,
): void {
  if (cover.flightSize === null) {
    PacksSql.insertGarbage(sql, cover.key, why, now);
    return;
  }
  const parts = cover.parts ?? PARTS_MAX;
  for (let n = 0; n < parts; n++)
    PacksSql.insertGarbage(sql, `${cover.key}/${String(n)}`, why, now);
}

/** Cover `cover` failed: what it may have stored is garbage. In the caller's transaction. */
function fail(
  sql: SqlStorage,
  cover: CoverSql.Cover,
  why: string,
  now: number,
): void {
  console.warn(`packs: cover ${cover.jobId} failed: ${why}`);
  garbage(sql, cover, "a cover that failed", now);
  CoverSql.endCover(sql, cover.id, "failed", why);
}

/** Cover `cover` is no longer streamed: its key is garbage. In the caller's transaction. */
function drop(
  sql: SqlStorage,
  cover: CoverSql.Cover,
  why: string,
  now: number,
): void {
  garbage(sql, cover, "a cover dropped: " + why, now);
  CoverSql.endCover(sql, cover.id, "dropped", why);
  console.info(`packs: cover ${cover.key} dropped: ${why}`);
}

/**
 * Drop every cover, the ready one and any still building, because `why`: what they hold may no longer be
 * anyone's to fetch (a removal released, say), and no ref_log row says so. A building cover's late report
 * is refused (reportCover takes only a running one), and whoever waits on it is woken once this
 * transaction has committed, to ask for a cover built after it. In the caller's transaction.
 */
function dropAll(sql: SqlStorage, why: string, now: number): void {
  const covers = (["base", "rest"] as const).flatMap((kind) => [
    CoverSql.selectCoverReady(sql, kind),
    CoverSql.selectCoverBuilding(sql, kind),
  ]);
  for (const cover of covers) {
    if (cover === undefined) continue;
    drop(sql, cover, why, now);
    if (cover.state !== "ready") queueMicrotask(() => wake(cover.jobId));
  }
}

/**
 * The covers whose `packs` a merge must respect (JobsOps planned): the rest ready or being built,
 * whose serving depends on them (restCovered), and the base being built. A ready base needs none:
 * what it holds is its own, and its ref keeps it. In the caller's transaction.
 */
function bound(sql: SqlStorage): CoverSql.Cover[] {
  return [
    CoverSql.selectCoverReady(sql, "rest"),
    CoverSql.selectCoverBuilding(sql, "rest"),
    CoverSql.selectCoverBuilding(sql, "base"),
  ].filter((c) => c !== undefined);
}

/**
 * A job replaced `inputs` with `outputs`, in its swap's transaction: a repack's merge (its output, or
 * none when it stored nothing), or a reclaim rewrite of one pack (its output, extras and kept pack, of
 * what it kept). Neither leaves out an object a cover needs: a merge drops only what another live pack
 * also holds, and a rewrite keeps what something still reaches, and a cover holds what its heads
 * reach. So a cover built from every input is built from the outputs now, and serves as before: no
 * output is a pack listed since it (restCovered), and its base, rest and since-packs are the same.
 * Dropping it instead built a whole-history pack again on the next clone after every reclaim. A rest
 * built from only some of a merge's inputs can't say what of the output it holds, so it's dropped (its
 * building one's waiter woken to ask again), as a merge did to it before; JobsOps planned keeps such
 * merges for when no other is due. A base answers only to its ref, so it keeps whatever it was built
 * from with the outputs in the inputs' place. A re-headed cover is kept through a merge (`by`) and
 * dropped by a rewrite, which may leave out what nothing reaches.
 */
function replaced(
  sql: SqlStorage,
  inputs: readonly string[],
  outputs: readonly string[],
  now: number,
  by: "merge" | "rewrite",
): void {
  const merged = new Set(inputs);
  const hidden = new Set(
    PacksSql.select(sql)
      .filter((p) => p.hidden)
      .map((p) => p.key),
  );
  const covers = (["base", "rest"] as const).flatMap((kind) => [
    CoverSql.selectCoverReady(sql, kind),
    CoverSql.selectCoverBuilding(sql, kind),
  ]);
  for (const cover of covers) {
    if (cover === undefined) continue;
    const taken = cover.packs.filter((k) => merged.has(k)).length;
    if (taken === 0) continue;
    // Re-headed, it holds every object its packs did, and a rewrite leaves out what nothing reaches
    // (perhaps a removed secret): dropped after a rewrite. A merge leaves out only what another
    // live pack holds, so after one it holds nothing the stored packs don't: kept, as a rest is,
    // unless an output is hidden (what only unadvertised refs reach, which it mustn't serve). A
    // duplicate pack's merge, seconds after every push from a repository that doesn't share the
    // remote's refs, dropped it before the repository ever settled into a base and rest (githost.ai
    // r117, 2026-12-17: each re-headed cover dropped within seconds of being ready).
    if (
      cover.reheaded &&
      (by === "rewrite" || outputs.some((k) => hidden.has(k)))
    ) {
      drop(sql, cover, "a pack it was re-headed from was replaced", now);
      if (cover.state !== "ready") queueMicrotask(() => wake(cover.jobId));
      continue;
    }
    // Kept, as a base always was, its packs now the merge's outputs beside those it kept, even when
    // the merge took others too: the outputs then hold objects it doesn't, and counted among its
    // packs, they're never streamed beside it as packs since, so a want only they hold isn't proven
    // there (planStream) and the clone's tail brings it instead. Dropping such a rest, as this once
    // did, left a repository repacking every few seconds with no cover for long (githost/githost,
    // 2026-12-17: rests dropped within a minute of being ready, clones waiting ~35 s for the next).
    const kept = cover.packs.filter((k) => !merged.has(k));
    CoverSql.setCoverPacks(sql, cover.id, [...kept, ...outputs]);
  }
}

/** Why the cover job `jobId` didn't make a cover, once it ended; undefined while it runs or if it did. */
function failure(sql: SqlStorage, jobId: string): string | undefined {
  const cover = CoverSql.selectCoverByJob(sql, jobId);
  return cover?.state === "failed" ? (cover.error ?? "failed") : undefined;
}

/**
 * Whether the cover job `jobId` has ended (ready and not suspended for its reach check, failed or
 * dropped), or never was.
 */
function ended(sql: SqlStorage, jobId: string): boolean {
  const cover = CoverSql.selectCoverByJob(sql, jobId);
  return (
    cover === undefined ||
    (cover.state === "ready"
      ? cover.checkingSeq === null
      : cover.state !== "running" && cover.state !== "reported")
  );
}

/**
 * Those waiting on a cover job, by its id: woken when it ends. In this object's memory, so a restart
 * loses them, and their clones end: git's retry finds the cover built, or asks again.
 */
const waiting = new Map<string, Set<() => void>>();

/** Resolves once the cover job `jobId` ends (wake), or `signal` aborts. */
function wait(jobId: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const set = waiting.get(jobId) ?? new Set<() => void>();
    waiting.set(jobId, set);
    const done = (): void => {
      set.delete(done);
      if (set.size === 0) waiting.delete(jobId);
      resolve();
    };
    set.add(done);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Wake whoever waits on the cover job `jobId`. After its transaction has committed. */
function wake(jobId: string): void {
  for (const done of [...(waiting.get(jobId) ?? [])]) done();
}

export type {
  Asked,
  CoverFlight,
  Covered,
  PacksCoverMessage as CoverMessage,
  PacksCoverReachMessage as CoverReachMessage,
  PacksCoverSwapMessage as CoverSwapMessage,
};
export {
  ask,
  renewDue,
  bound,
  concatBytes,
  concatOf,
  covered,
  flightPlan,
  dropAll,
  ended,
  failure,
  reach,
  recordReport,
  refsMoved,
  replaced,
  start,
  swap,
  wait,
};
