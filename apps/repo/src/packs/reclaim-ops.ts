// Reclaim (design/repo-packs.md, "Reclaim"; the gateway's repo.ts frozen-pack rewrite): how a
// pushed-away object leaves storage. A must-not-be-lost saga of Container jobs, each one message
// that starts it and one swap that ends it (jobs-ops.ts):
//
// 1. A deletion or a forced update (refs), or a kept tip's expiry, marks reclaim due: at once if the
//    last scan was a day ago, else a day after it (noteReclaim). A frozen pack that may overlap older
//    ones, never scanned, marks it due at once (noteInsert): the scan's exact count settles it.
// 2. packs/reclaim starts one job, under a job grant: the rewrite of the pack the last scan picked
//    (reclaimPick), or of the one to collect again, else a scan. A job already running leaves the
//    mark set, and its swap sends packs/reclaim again.
// 3. Its swap. A scan writes pack_live and settles each pack's duplicates. A rewrite whose pack is
//    still listed replaces it in place; its extras are listed after the rest; the old pack is
//    garbage and joins every grant's `forget` list, so no engine serves it again.
//
// One departure from the design: a root that moved during a rewrite (a push, a new pull head) doesn't
// refuse the swap. Its job is started again with the same key and the roots now, and the engine
// collects it by key, walking only beyond what it reached (engine reclaim.rs `collect`): minutes of
// rewrite aren't thrown away, and what moved roots reach that only the old pack held goes into an
// extra pack. As the gateway's reclaim did.
//
// In a fork network (plat-actors' rule, forks.md): each member reclaims over its own roots, and a
// rewrite picks only packs under its own prefix. A fork's borrowed packs are their owner's to
// rewrite: rewriting one would copy the owner's objects into the fork's prefix and drop the borrowed
// key without releasing it. A fork that reaches an object only through the owner's old pack still
// lists that pack, and collect (collect-ops.ts) deletes the owner's garbage only once the ledger
// says no member borrows it, so what a fork reaches stays stored. The cost is storage: an old pack
// lives as long as a fork lists it, as GitHub keeps what any fork in a network reaches.
import {
  type Job,
  MAX_ROOTS_DELTA,
  type RewriteResult,
  type ScanResult,
  rootsDigest,
} from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ObjectsSql from "../objects/objects-sql.ts";
import * as DecisionsSql from "../decisions/decisions-sql.ts";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";
import type * as Repo from "../repo/repo.ts";
import {
  jobDeadlineMs,
  type ReclaimMessage,
  type SwapMessage,
} from "./jobs.ts";
import * as CollectOps from "./collect-ops.ts";
import * as CoverOps from "./cover-ops.ts";
import * as GuardSql from "./guard-sql.ts";
import * as OrphansOps from "./orphans-ops.ts";
import { visibleQueries } from "./readable-ops.ts";
import type * as Packs from "./packs.ts";
import * as PacksSql from "./packs-sql.ts";
import * as RemovalOps from "./removal-ops.ts";
import * as SearchOps from "../search/search-ops.ts";
import { REPACK_MAX_BYTES, objectsOf, reclaimPick } from "./plan.ts";

/** A scan runs at most this often after a deletion or a forced update (the gateway's). */
const RECLAIM_EVERY_MS = 24 * 3_600_000;
/**
 * ... but this soon after one when a pack holds a tip no ref reached: until it's gone, the engine
 * builds every clone of the repository, which costs far more than a walk of its history.
 */
const RECLAIM_STRAY_MS = 10 * 60_000;
/** A reclaim job that failed or wasn't started is tried again after this. */
const RECLAIM_RETRY_MS = 10 * 60_000;
/**
 * A rewrite a moved root kept from swapping is collected again this long after, not at once: on a
 * repository whose refs move all day, at once meant a job back to back with the last for as long as
 * pushes kept landing (githost/githost, 2026-12-17). Each collect walks only what the roots that
 * moved reach beyond the rewrite's set and copies only the roots that changed, so the wait coalesces
 * the pushes of a minute into one step, and bounds the steps an hour whatever the push rate. Under
 * an engine's idle timeout, so the collect finds the rewrite it continues still on the engine's disk.
 */
const RECLAIM_COLLECT_MS = 60_000;

/**
 * The roots log's update guard (guard-sql.ts): the first replacement of a pack listed at the update
 * waits GUARD_FIRST_MS after it's recorded, so the people watching can read what it would drop
 * before anything is; a replaced one is kept GUARD_KEEP_MS, so it can be put back; and a rewrite that
 * would drop more than the last scan before the update judged unneeded (all of a pack listed
 * hidden), by over GUARD_MARGIN_MIN or a tenth, is held for a person. A removal someone asked for is none of these.
 */
const GUARD_FIRST_MS = 24 * 3_600_000;
const GUARD_KEEP_MS = 7 * 24 * 3_600_000;
const GUARD_MARGIN_MIN = 1024 * 1024;
/**
 * The most roots a job takes: its roots object is one EngineService put (MAX_PUT, 100 MiB, at 41
 * bytes a root). Past it reclaim doesn't run, rather than walk from part of them (which would drop
 * what the rest reach), and says so with the count.
 */
const MAX_ROOTS = Math.floor((100 * 1024 * 1024) / 41); // ROOT_LINE

/** One root in the roots object: an object id and a newline. */
const ROOT_LINE = 41;

/** Roots a page of the roots object holds: one SQL read each, as the put pulls them. */
const ROOTS_PAGE = 4_096;

/**
 * What everything live is reachable from, each a SELECT of `oid` from the aspect that owns it: the
 * refs and kept tips (with peeled targets), the pull requests' heads, bases and merge commits, the
 * merge queue's heads and groups, open decisions' heads, draft releases' commit targets, and objects
 * made through the API that no ref has reached yet. Run inside packs' SQL
 * (PacksSql.copyRootsPage, selectRootMoved), so no list of them is held, however many.
 */
const STAYING_QUERIES: readonly string[] = [
  ...RefsSql.ROOTS,
  ...PullsSql.ROOTS,
  ...MergeQueueSql.ROOTS,
  ...DecisionsSql.ROOTS,
  ...ReleasesSql.ROOTS,
  ...ObjectsSql.ROOTS,
];

/**
 * Every root: those that stay, and a commit being removed for good while the removal's rounds let go of
 * what holds it (PacksSql.REMOVAL_ROOTS; removal-ops.ts). The rounds' jobs take STAYING_QUERIES.
 */
const ROOT_QUERIES: readonly string[] = [
  ...STAYING_QUERIES,
  ...PacksSql.REMOVAL_ROOTS,
];

/** Rows a page of the copy into pack_job_roots reads: what a request may wait behind. */
const COPY_PAGE = 4_096;

/** Changes a fold of the roots log takes at once, and roots a page of the seed (syncRoots). */
const FOLD_PAGE = 512;
/** Roots and changes one step of a sync takes, before its caller's message is sent again. */
const SYNC_ROWS = 4_096;
/** Live roots a page of the comparison before a rewrite's swap takes (wrongRoots). */
const COMPARE_PAGE = 2_048;
/** Changes the log may hold before they're folded though no reclaim is due (foldLong). */
const LOG_LONG = 4_096;
/** pack_work's cursor while pack_roots is seeded: the query it's at, and the last row it took. */
const SEED = "roots-seed";

/**
 * A new roots object is stored once a job's delta from the one in force would list more than an
 * eighth of the roots, at least ROOTS_DELTA_MIN and at most ROOTS_DELTA_MAX ids (under the engine's
 * MAX_ROOTS_DELTA): each root read to write one is paid for by that many changes.
 */
const ROOTS_DELTA_MIN = 512;
const ROOTS_DELTA_MAX = 4_096;

const isOid = (o: string): boolean => /^[0-9a-f]{40}$/.test(o);

/**
 * Bring reclaim's roots up to date for a job about to start that walks every root (a scan, a
 * rewrite, a check): from what changed, never by reading every root
 * (program projects/platform/notebooks/pack-upkeep.md, step 2b).
 *
 * 1. Each table the root queries read logs its changes (pack_roots_changed, by trigger). They're
 *    folded into pack_roots a page at a time: each id logged is asked of the root queries (an index
 *    probe each), and only rows whose state changes are written.
 * 2. The engine walks from a roots object in R2 (the base) and the job's delta from it
 *    (PacksSql.selectJobRoots; EngineDomain applies it). A new base is stored once the delta
 *    outgrows its bound.
 * 3. A job's swap asks the log what changed since this fold (PacksSql.selectRootsChanged). So no
 *    fold runs while a job other than `self` (the caller's own) runs: the caller's start finds that
 *    job and waits for it.
 * 4. A rewrite drops what the list doesn't reach, so before its swap the whole list is held against
 *    the queries (wrongRoots). A list that's wrong keeps the old pack, and is seeded again.
 *
 * The first time, after a list found wrong, and after a deploy that changes the queries, pack_roots
 * is seeded from every root there is (seedPage): what changes meanwhile is logged, and folded after. After a new base is stored, its rows settle a page at a time
 * (PacksSql.settleRootsPage) before the next fold: the first base touches every root. A step takes at most SYNC_ROWS rows, seed and fold together, a
 * page a transaction, so a repository of any size stays within what one message may do: `done`
 * false, there's more, and the caller sends its message again. Never throws: a base that couldn't be stored leaves the one in
 * force, and the start finds the delta too long, or no base, and says so.
 */
async function syncRoots(
  context: Repo.Context,
  self: string | undefined,
): Promise<Copied> {
  const { sql } = context;
  const asked = askedOf(sql);
  // Before the first change: a deletion or a move during the fold marks packs this scan can't vouch for.
  const marked = PacksSql.selectWorkCursor(sql, MARKED);
  if (PacksSql.selectJobRunning(sql, self))
    return { asked, marked, done: true };
  const { repoId } = context.entity;
  const shown = visibleQueries(repoId);
  const base = PacksSql.selectRootsBase(sql);
  if (base !== undefined && base.queries !== queriesText(repoId))
    context.storage.transactionSync(() => {
      PacksSql.dropRootsBase(sql, Date.now());
    });
  let done = false;
  let rows = 0;
  for (;;) {
    for (; rows < SYNC_ROWS && !done;) {
      if (rows > 0) await scheduler.wait(0);
      const page = context.storage.transactionSync(() =>
        PacksSql.selectRootsBase(sql) === undefined
          ? { rows: seedPage(sql, repoId), done: false }
          : PacksSql.settlingRoots(sql)
            ? { rows: PacksSql.settleRootsPage(sql, FOLD_PAGE), done: false }
            : foldPage(sql, shown),
      );
      rows += page.rows;
      ({ done } = page);
    }
    if (!done) return { asked, marked, done };
    const base = PacksSql.selectRootsBase(sql);
    const delta = PacksSql.countRootsDelta(sql);
    const bound = Math.min(
      ROOTS_DELTA_MAX,
      Math.max(ROOTS_DELTA_MIN, Math.floor((base?.count ?? 0) / 8)),
    );
    if (base?.key !== null && base?.key !== undefined && delta <= bound)
      return { asked, marked, done };
    await rebase(context);
    // Stored: its rows settle, a page at a time, before anything folds or a job starts.
    if (!PacksSql.settlingRoots(sql)) return { asked, marked, done };
    done = false;
  }
}

/** One page of the log folded into pack_roots, in the caller's transaction. `done`: it was the last. */
function foldPage(
  sql: SqlStorage,
  shown: readonly string[],
): { readonly rows: number; readonly done: boolean } {
  const page = PacksSql.selectChanged(sql, FOLD_PAGE);
  const last = page.at(-1);
  if (last === undefined) return { rows: 0, done: true };
  const ids = [...new Set(page.map((r) => r.oid))].filter(isOid);
  const roots = PacksSql.selectRootsAmong(sql, ROOT_QUERIES, ids);
  PacksSql.foldChanged(
    sql,
    [...roots],
    PacksSql.selectRootsAmong(sql, shown, [...roots]),
    ids.filter((o) => !roots.has(o)),
    last.seq,
  );
  return { rows: page.length, done: page.length < FOLD_PAGE };
}

/**
 * One page of the roots there are into pack_roots, and the cursor after it, in the caller's
 * transaction: the log has every change since its triggers were made, so a root a page already
 * passed, or that goes after it, is put right by the folds that follow. After the last, the base is
 * there, its object not yet. The cursor names the queries it walks: a deploy that changes them
 * starts the walk again. A seed that found rows there already (a list seeded again) then walks
 * those, so one that isn't a root, or is on the wrong side, is put right too. → the rows it took.
 */
function seedPage(sql: SqlStorage, repoId: number): number {
  const shown = visibleQueries(repoId);
  const queries = queriesText(repoId);
  const kept = PacksSql.selectWorkCursor(sql, SEED);
  const was = kept === null ? undefined : (JSON.parse(kept) as SeedCursor);
  const at: SeedCursor =
    was?.queries === queries
      ? was
      : {
          queries,
          query: 0,
          after: Number.MIN_SAFE_INTEGER,
          listed: PacksSql.anyRoots(sql) ? "" : null,
        };
  const { query, after, listed } = at;
  const from = ROOT_QUERIES[query];
  if (from === undefined) {
    const page =
      listed === null
        ? []
        : PacksSql.selectLiveRootsAfter(sql, listed, FOLD_PAGE);
    const last = page.at(-1);
    if (last === undefined) {
      PacksSql.setRootsBase(sql, { key: null, count: 0, visible: 0, queries });
      PacksSql.setWorkCursor(sql, SEED, null);
      return 0;
    }
    const ids = page.map((r) => r.oid);
    const roots = PacksSql.selectRootsAmong(sql, ROOT_QUERIES, ids);
    PacksSql.foldChanged(
      sql,
      [...roots],
      PacksSql.selectRootsAmong(sql, shown, [...roots]),
      ids.filter((o) => !roots.has(o)),
      0,
    );
    const next: SeedCursor = { ...at, listed: last.oid };
    PacksSql.setWorkCursor(sql, SEED, JSON.stringify(next));
    return page.length;
  }
  const page = PacksSql.selectRootsAfter(sql, from, after, FOLD_PAGE);
  const ids = [...new Set(page.map((r) => r.oid))].filter(isOid);
  // No log row is folded (seq starts at 1), and none of a page read now is gone.
  PacksSql.foldChanged(
    sql,
    ids,
    PacksSql.selectRootsAmong(sql, shown, ids),
    [],
    0,
  );
  const last = page.length < FOLD_PAGE ? undefined : page.at(-1)?.k;
  const next: SeedCursor =
    last === undefined
      ? { ...at, query: query + 1, after: Number.MIN_SAFE_INTEGER }
      : { ...at, after: last };
  PacksSql.setWorkCursor(sql, SEED, JSON.stringify(next));
  return page.length;
}

type SeedCursor = {
  readonly queries: string;
  readonly query: number;
  readonly after: number;
  /** The last of the rows there before the seed that it has put right; null: there were none. */
  readonly listed: string | null;
};

/** What decides which roots there are, and which side each is on: the list is seeded by these. */
const queriesText = (repoId: number): string =>
  [...ROOT_QUERIES, "visible:", ...visibleQueries(repoId)].join("\n");

/** Whether a root moved since the running job was given its roots (PacksSql.selectRootsChanged). */
const rootsChanged = (sql: SqlStorage, repoId: number): boolean =>
  PacksSql.selectRootsChanged(sql, ROOT_QUERIES, queriesText(repoId));

/**
 * The roots pack_roots has wrong, held against every root the queries find: none, unless a change
 * went unlogged. Asked before a rewrite is swapped in, which is when what the list misses would be
 * lost. Nothing folds while the rewrite's job is there, so this is the list it was given, and each
 * page is judged with the log as it stands. Reads every root, a page at a time, letting requests run
 * between pages; stops at the first page that's wrong.
 */
async function wrongRoots(context: Repo.Context): Promise<readonly string[]> {
  const { sql } = context;
  const shown = visibleQueries(context.entity.repoId);
  for (let after: string | undefined = ""; after !== undefined;) {
    if (after !== "") await scheduler.wait(0);
    const page = PacksSql.compareRootsPage(
      sql,
      ROOT_QUERIES,
      shown,
      after,
      COMPARE_PAGE,
    );
    if (page.wrong.length > 0) return page.wrong;
    after = page.next;
  }
  return [];
}

/**
 * Fold the log once it's long, after a job: a repository that's pushed to and never due a reclaim
 * would keep every change. Before the first seed, which reads every root itself, the oldest just go.
 */
async function foldLong(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const { repoId } = context.entity;
  for (let rows = 0; rows < SYNC_ROWS; rows += FOLD_PAGE) {
    if (
      PacksSql.lengthOfLog(sql) <= LOG_LONG ||
      PacksSql.selectJobRunning(sql) ||
      syncs.has(context)
    )
      return;
    context.storage.transactionSync(() => {
      const base = PacksSql.selectRootsBase(sql);
      if (base === undefined) {
        // A seed under way needs what was logged since it began.
        if (PacksSql.selectWorkCursor(sql, SEED) === null)
          PacksSql.trimLog(sql, FOLD_PAGE);
      } else if (
        base.queries === queriesText(repoId) &&
        !PacksSql.settlingRoots(sql)
      )
        foldPage(sql, visibleQueries(repoId));
    });
    await scheduler.wait(0);
  }
}

/**
 * Store a new base: every live root, the visible first, as a roots object in R2 (one put), and the
 * one it replaces garbage. Reads every root once; ROOTS_DELTA_MIN changes or more pay for it.
 */
async function rebase(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const { count, visible } = PacksSql.countLiveRoots(sql);
  if (count > MAX_ROOTS) return;
  const now = Date.now();
  const key = `${storageKey(context.entity.repoId)}/${String(now)}-${crypto.randomUUID()}.roots`;
  // Garbage until it's in force: a put that fails, or a object stored as the DO restarts, goes.
  context.storage.transactionSync(() => {
    PacksSql.insertGarbage(sql, key, "a roots object being stored", now);
  });
  try {
    const granted = await grantFor(context, "job", null, PacksSql.select(sql));
    await context.ports.engine.putRoots(
      granted,
      key,
      liveRootsBody(sql),
      count * ROOT_LINE,
    );
  } catch (error) {
    console.warn(
      `packs: r${String(context.entity.repoId)}'s roots object not stored: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  context.storage.transactionSync(() => {
    const old = PacksSql.selectRootsBase(sql);
    PacksSql.deleteGarbage(sql, [key]);
    PacksSql.settleRootsBase(
      sql,
      { key, count, visible, queries: queriesText(context.entity.repoId) },
      now,
    );
    if (old?.key !== undefined && old.key !== null)
      PacksSql.insertGarbage(sql, old.key, "a roots object replaced", now);
  });
}

/** pack_roots' live roots, the visible first, as a roots object's bytes, a page at a time. */
function liveRootsBody(sql: SqlStorage): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let after = { oid: "", visible: true };
  return new ReadableStream<Uint8Array>({
    pull(c) {
      const page = PacksSql.selectLiveRootsPage(sql, after, ROOTS_PAGE);
      const last = page[page.length - 1];
      if (last === undefined) {
        c.close();
        return;
      }
      after = last;
      c.enqueue(encoder.encode(page.map((r) => r.oid).join("\n") + "\n"));
    },
  });
}

/**
 * A job's roots from the base and its delta (syncRoots): undefined, said in the log, when there's
 * no base to send, or the delta outgrew what a job carries (a new base couldn't be stored).
 */
function jobRoots(
  sql: SqlStorage,
  repoId: number,
):
  | (PacksSql.JobRoots & {
      readonly job: Pick<Extract<Job, { kind: "scan" }>, "roots">;
    })
  | undefined {
  const roots = PacksSql.selectJobRoots(sql);
  const { delta } = roots ?? { delta: undefined };
  const ids =
    delta === undefined
      ? 0
      : delta.visible.length + delta.kept.length + delta.removed.length;
  if (roots === undefined || ids > MAX_ROOTS_DELTA) {
    console.warn(
      `packs: r${String(repoId)} has ${roots === undefined ? "no roots object" : `a roots delta of ${String(ids)}`}: not started`,
    );
    return undefined;
  }
  return {
    ...roots,
    job: {
      roots: {
        key: roots.key,
        count: roots.count,
        ...(ids === 0 ? {} : { delta: roots.delta }),
      },
    },
  };
}

/**
 * Record what `job`'s roots are sent as (RootsRead), before its start: its report has to say the
 * same, or nothing is swapped in from it (JobsOps.recordReport). A job of another kind sends none.
 */
async function noteRootsSent(
  context: Repo.Context,
  jobId: string,
  job: Job,
): Promise<void> {
  if (job.kind !== "scan" && job.kind !== "rewrite" && job.kind !== "check")
    return;
  const digest = await rootsDigest(job.roots);
  context.storage.transactionSync(() => {
    PacksSql.setRootsSent(context.sql, jobId, {
      key: job.roots.key,
      count: job.roots.count ?? null,
      digest,
    });
  });
}

/**
 * Bring pack_job_roots to every root now, for the job about to start, a page at a time, letting the
 * requests that arrived meanwhile run between pages: copied in one statement, 200,000 roots held
 * the object for 0.4 s. Called only while no rewrite runs, whose swap reads the table.
 *
 * The table is kept between jobs, not cleared: the roots that are gone leave it, the new ones join
 * it, and the rest are only read. Cleared and copied whole, every job wrote each root twice over,
 * with its index entry (about 18,000 rows a job on githost/githost, and a job every 20 s); brought up
 * to date, a job writes as many rows as roots changed since the last (projects/platform/notebooks/
 * pack-upkeep.md, in the program repository). Reading every root once a job stays: the roots object
 * the engine walks from names them all.
 *
 * One copy at a time for an object: a caller that finds one of the same `queries` under way joins
 * it, and one of others waits for it to end and then copies its own. Two at once would clear and
 * fill the one table under each other, and a job started from part of the roots would drop what
 * the rest reach. Of the callers that joined, one starts its job (each start's transaction looks
 * for a running one). `queries` is all of ROOT_QUERIES unless a job asks about some of them (a
 * removal's look, holders.ts).
 *
 * → what ASKED's cursor was as the copy began (askedOf), for its joiners too: a removal asked for
 * since may be missing from the copy, so a scan from it doesn't answer that one.
 *
 * The roots may move between pages. The caller reads the pack list after the copy, in the
 * transaction that starts the job, so each root copied has its objects in a pack the job is given.
 * A root that a page missed is still a root at the rewrite's swap, which finds it (selectRootMoved)
 * and collects again; one that has since gone only keeps its objects for longer.
 */
function copyRoots(
  context: Repo.Context,
  queries: readonly string[] = ROOT_QUERIES,
  how: { readonly self?: string } = {},
): Promise<Copied> {
  if (queries === ROOT_QUERIES) {
    const under = syncs.get(context);
    if (under !== undefined) return under;
    const sync = syncRoots(context, how.self).finally(() => {
      if (syncs.get(context) === sync) syncs.delete(context);
    });
    syncs.set(context, sync);
    return sync;
  }
  const under = copies.get(context);
  if (under !== undefined)
    return under.queries === queries
      ? under.copy
      : under.copy.then(() => copyRoots(context, queries));
  const copy = copyPages(context.sql, context.entity.repoId, queries).finally(
    () => {
      if (copies.get(context)?.copy === copy) copies.delete(context);
    },
  );
  copies.set(context, { queries, copy });
  return copy;
}

/** The sync of every root under way for each object, if one is (syncRoots). */
const syncs = new WeakMap<Repo.Context, Promise<Copied>>();

/** The copy under way for each object, if one is, and of which roots. */
const copies = new WeakMap<
  Repo.Context,
  { readonly queries: readonly string[]; readonly copy: Promise<Copied> }
>();

/** The cursors a copy began at: ASKED's and MARKED's; and whether it ended, or is to go on (syncRoots). */
type Copied = {
  readonly asked: string | null;
  readonly marked: string | null;
  readonly done: boolean;
};

async function copyPages(
  sql: SqlStorage,
  repoId: number,
  queries: readonly string[],
): Promise<Copied> {
  const asked = askedOf(sql);
  // Before the first root: a deletion or a move during the copy marks packs this scan can't vouch for.
  const marked = PacksSql.selectWorkCursor(sql, MARKED);
  // The roots a clone may reach first, so the roots object lists them first (rootsBody). Only for
  // a copy of every root that stays: a job that asks about some roots (a removal's steps, holders.ts)
  // gets those and no others, or refs would answer for what a removal lets go of.
  const whole = queries === ROOT_QUERIES || queries === STAYING_QUERIES;
  const shown = whole ? visibleQueries(repoId) : [];
  // Out first: what no query has now, and the visible flag of what no visible query has.
  let last: string | undefined = "";
  while (last !== undefined) {
    last = PacksSql.pruneRootsPage(sql, queries, shown, last, COPY_PAGE);
    if (last !== undefined) await scheduler.wait(0);
  }
  // Then in: what isn't there yet, and the visible flag of what's visible now.
  const passes = [
    ...shown.map((query) => ({
      query,
      visible: true,
    })),
    ...queries.map((query) => ({ query, visible: false })),
  ];
  for (const { query, visible } of passes) {
    let after: number | undefined = 0;
    while (after !== undefined) {
      after = PacksSql.copyRootsPage(sql, query, after, COPY_PAGE, visible);
      if (after !== undefined) await scheduler.wait(0);
    }
  }
  return { asked, marked, done: true };
}

/**
 * pack_work's mark of packs marked for what a clone mayn't be given (noteHidden): its cursor is an id
 * new with each marking; `scan:<job>` once a scan whose roots were copied after the last began; and
 * SCANNED once that scan swapped. A scan clears marks only when the cursor is still its own at its
 * swap: one whose roots predate a marking can't vouch for
 * the pack it marked.
 */
const MARKED = "hidden-marked";
const MARKS_SCANNED = "scanned";
const scanCursor = (jobId: string): string => "scan:" + jobId;

/** Whether a scan whose roots were copied now may clear marks (no marking since the copy began). */
const marksClear = (sql: SqlStorage, jobId: string): boolean =>
  PacksSql.selectWork(sql, MARKED) === undefined ||
  PacksSql.selectWorkCursor(sql, MARKED) === scanCursor(jobId);

/** Whether a marking came after every scan that began since: one is due to look. */
const marksUnscanned = (sql: SqlStorage): boolean => {
  if (PacksSql.selectWork(sql, MARKED) === undefined) return false;
  const c = PacksSql.selectWorkCursor(sql, MARKED);
  return c !== MARKS_SCANNED && !(c ?? "").startsWith("scan:");
};

/**
 * Refs moved, in the write's transaction (RefsOps.applyRefs). A deletion or forced update (`kept`)
 * leaves the old tip reached only by its kept tip: every listed pack is marked (PacksSql.markUnknown,
 * MOVED_TIP) until reclaim's scan clears the mark or its rewrite splits the commits off. What a kept
 * tip reaches may be read by id by any reader, so such a pack is still streamed whole to one
 * (plan.ts holdsUnreadable), and still given to a read by id. A read by id still may be given what they hold: a kept tip's commits may be read.
 * New packs aren't marked: an ordinary fetch of a newer push still streams. Any other move to an
 * object (`moved`) may make a ref reach into a hidden pack (a restore, a branch at an old commit, a
 * merge onto one): the hidden packs are marked, so a clone isn't streamed without them. A push
 * never needs them (its check sees only the packs that aren't hidden), so the caller leaves pushes
 * out. Either way the scan is due soon: RECLAIM_STRAY_MS after the last at most.
 */
function noteHidden(
  sql: SqlStorage,
  marks: { readonly kept: boolean; readonly moved: boolean },
  now: number,
): void {
  const hidden = marks.moved && PacksSql.hasHidden(sql);
  if (!marks.kept && !hidden) return;
  // Not the hidden packs: a deletion or a forced update only takes reach away, so no ref comes to
  // reach into one, and a fetch's grant leaves them out while they're unmarked (packsFor).
  if (marks.kept) PacksSql.markUnknown(sql, "visible", PacksSql.MOVED_TIP);
  if (hidden) PacksSql.markUnknown(sql, "hidden");
  noteMarked(sql, now);
}

/**
 * Kept tips were taken out for good (an administrator's expiry or removal of one or all, or a
 * removal's letting go), in its transaction: what only they reached may be read by id no more.
 * Every listed pack is marked UNKNOWN_TIP, so none listed since the scan vouches for a read by id
 * until the next scan, which is due soon. What the scan in force found reachable through them it
 * still vouches for until that scan swaps (PacksSql.selectReadable): this isn't removing a commit,
 * which the removals flow does at once (removal-ops.ts). The window's own expiry (refs-actor) doesn't
 * mark: its tips only age out, and the scan it asks for settles them.
 */
function noteExpired(sql: SqlStorage, now: number): void {
  PacksSql.markUnknown(sql, "all");
  noteMarked(sql, now);
  // A clone's cover outlives a deletion (cover-ops keptCounts): it may hold what only the kept tips
  // taken out reached, which no reader may be given now, and no ref_log row says which. Dropped,
  // before the next clone could stream it (rev-auth).
  CoverOps.dropAll(sql, "kept tips taken out for good", now);
}

/** Packs were marked: a scan that copied its roots before now may not clear them, and one is due. */
function noteMarked(sql: SqlStorage, now: number): void {
  PacksSql.setWork(sql, MARKED, now);
  PacksSql.setWorkCursor(sql, MARKED, crypto.randomUUID());
  noteStray(sql, now);
}

/**
 * The job's roots (pack_job_roots), as its roots object's bytes: each an object id and a newline,
 * a page read from SQL each time the put pulls, so at most a page is held.
 */
function rootsBody(sql: SqlStorage): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let after = { oid: "", visible: true };
  return new ReadableStream<Uint8Array>({
    pull(c) {
      const page = PacksSql.selectRootsPage(sql, after, ROOTS_PAGE);
      const last = page[page.length - 1];
      if (last === undefined) {
        c.close();
        return;
      }
      after = last;
      c.enqueue(encoder.encode(page.map((r) => r.oid).join("\n") + "\n"));
    },
  });
}

/**
 * Mark reclaim due by `at`: earlier than a mark already set moves it, and sends packs/reclaim for
 * the new time (one waiting for later is brought forward).
 */
function markReclaim(sql: SqlStorage, at: number): void {
  const due = PacksSql.selectWork(sql, "reclaim");
  if (due !== undefined && due <= at) return;
  PacksSql.setWork(sql, "reclaim", at);
  stepAt(sql, at);
}

/**
 * Have a packs/reclaim run by `at`. One waiting is brought forward, so a step can run before its mark
 * is due (the mark moved later since): it queues itself here for then, or nothing would come back.
 */
function stepAt(sql: SqlStorage, at: number): void {
  QueueSql.ensure<ReclaimMessage>(
    sql,
    { type: "packs/reclaim" },
    { priority: stepPriority(sql), scheduled: at },
  );
}

/**
 * pack_work's mark while a person waits for reclaim: set by askReclaim, cleared as it settles. Its
 * cursor says whether a scan has looked since they asked: an id new with each ask, then the job id
 * of a scan whose roots were copied after it, then SCANNED once that scan has swapped. Until then
 * the numbers reclaim picks by (pack_live) are older than the ask, and finding nothing to rewrite in
 * them says nothing about what was just removed. Compared, never ordered: two things in one
 * millisecond have no order by the clock.
 */
const ASKED = PacksSql.RECLAIM_ASKED;
const SCANNED = "scanned";

/** ASKED's cursor. */
const askedOf = (sql: SqlStorage): string | null =>
  PacksSql.selectWorkCursor(sql, ASKED);

/** Whether a person waits whose ask no scan has answered yet. */
const unanswered = (sql: SqlStorage): boolean =>
  PacksSql.selectWork(sql, ASKED) !== undefined && askedOf(sql) !== SCANNED;

/**
 * A merge copied its packs' unreachable objects into a pack no scan has seen: while a person waits,
 * reclaim scans again before it settles. In the merge's swap.
 */
function noteMerged(sql: SqlStorage): void {
  if (PacksSql.selectWork(sql, ASKED) !== undefined)
    PacksSql.setWorkCursor(sql, ASKED, crypto.randomUUID());
}

/**
 * A person took something back and waits for it to go (a kept tip removed, an administrator's
 * expiry): reclaim is due now, and each of its steps goes ahead of the queue's background work until
 * it settles, however much of that is waiting: the message waiting already is raised above it. It settles
 * only after a scan that began after this (next): a pack an older scan left waiting may be rewritten
 * first, and isn't an answer.
 */
function askReclaim(sql: SqlStorage, now: number): void {
  // Nothing kept by the update's guard stays past it: a kept pack may hold what's taken back.
  if (GuardSql.noteRemoval(sql, now) > 0) CollectOps.armAt(sql, now);
  PacksSql.setWork(sql, ASKED, now);
  PacksSql.setWorkCursor(sql, ASKED, crypto.randomUUID());
  PacksSql.setWork(sql, "reclaim", now);
  QueueSql.ensure<ReclaimMessage>(
    sql,
    { type: "packs/reclaim" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/** Whether no one waits for reclaim: what it was last asked for is settled (ASKED cleared). */
function settled(sql: SqlStorage): boolean {
  return PacksSql.selectWork(sql, ASKED) === undefined;
}

/** A reclaim step's priority, and that of a job's swap it may wait on: foreground while it's asked for. */
function stepPriority(sql: SqlStorage): Queue.Priority {
  return PacksSql.selectWork(sql, ASKED) === undefined
    ? Queue.PRIORITY_BACKGROUND
    : Queue.PRIORITY_FOREGROUND;
}

/**
 * A deletion or a forced update, or a kept tip's expiry, may have left objects unreachable: the scan
 * is due, a day after the last at most. In the write's transaction.
 */
function noteReclaim(sql: SqlStorage, now: number): void {
  markReclaim(
    sql,
    Math.max(now, PacksSql.selectScannedAt(sql) + RECLAIM_EVERY_MS),
  );
}

/** A listed pack holds a tip no ref reached (a push's refused ref): the scan is due, RECLAIM_STRAY_MS after the last at most. */
function noteStray(sql: SqlStorage, now: number): void {
  markReclaim(
    sql,
    Math.max(now, PacksSql.selectScannedAt(sql) + RECLAIM_STRAY_MS),
  );
}

/** After a job's swap: a reclaim waiting on it goes now (it found the job running). */
function afterJob(sql: SqlStorage, now: number): void {
  const due = PacksSql.selectWork(sql, "reclaim");
  if (due !== undefined)
    QueueSql.ensure<ReclaimMessage>(
      sql,
      { type: "packs/reclaim" },
      { priority: stepPriority(sql), scheduled: Math.max(now, due) },
    );
}

/**
 * The pack the rewrite takes next (reclaimPick), from those under the repository's own prefix: a
 * borrowed pack is its owner's to rewrite.
 */
function pickOf(sql: SqlStorage, repoId: number): string | undefined {
  return verdictOf(sql, repoId).key;
}

function verdictOf(
  sql: SqlStorage,
  repoId: number,
): ReturnType<typeof reclaimPick> {
  const own = storageKey(repoId) + "/";
  // A rewrite held for a person (the update's guard) waits for them; the others go on.
  const held = GuardSql.selectHeldKeys(sql);
  return reclaimPick(
    PacksSql.selectLive(sql).filter(
      (p) => p.key.startsWith(own) && !held.has(p.key),
    ),
    REPACK_MAX_BYTES,
  );
}

/**
 * After a swap: the next rewrite due at once, or the scan a person's ask still waits for (with
 * nothing left to rewrite, the next pass scans), or reclaim settled until something marks it again,
 * said in the log with why, so a repository's storage can be told apart as under the threshold,
 * never scanned, or refused (whose job row says why).
 */
function next(sql: SqlStorage, repoId: number, now: number): void {
  const v = verdictOf(sql, repoId);
  if (v.key !== undefined || unanswered(sql)) {
    markReclaim(sql, now);
    return;
  }
  // A pack was marked after the last scan's roots were copied (a deletion during it): no scan can
  // have cleared that mark, so one is due, a minute on: the markings of that minute go to one scan.
  // At once, a repository force-pushed every few minutes scanned after every swap, back to back. On
  // the stray cadence (RECLAIM_STRAY_MS after the scan that just ended), the marks stood ten minutes,
  // and while a pack is marked the engine builds every clone whole, which costs more than the scan
  // (kept-removed's system test: a deletion during the first scan left its marks past 180 s).
  if (marksUnscanned(sql)) {
    markReclaim(sql, now + RECLAIM_COLLECT_MS);
    return;
  }
  PacksSql.clearWork(sql, ASKED);
  console.info(`packs: r${String(repoId)} reclaim settled: ${v.why}`);
}

/** The keys listed before `pick`, oldest first: the packs a rewrite of it leaves their objects to. */
function olderThan(packs: readonly PacksSql.Val[], pick: string): string[] {
  const at = packs.findIndex((p) => p.key === pick);
  return packs.slice(0, Math.max(at, 0)).map((p) => p.key);
}

/**
 * Why a rewrite's stored output can't replace its pack, or undefined when it still can. The engine
 * left out of it every reachable object a pack listed before the pick held; a repack that merged
 * one of those packs since left out of its output what the pick still held (a kept pack), so
 * swapping the rewrite in would drop the object from every pack (rev-engine's E1). So the output
 * is good only while its pack and every pack older than it at planning are still listed.
 */
function staleOf(
  packs: readonly PacksSql.Val[],
  collect: PacksSql.Collect,
): string | undefined {
  const listed = new Set(packs.map((p) => p.key));
  if (!listed.has(collect.pick)) return "its pack left the list";
  if (collect.older === undefined)
    return "planned before older packs were kept";
  return collect.older.every((k) => listed.has(k))
    ? undefined
    : "a pack older than it left the list";
}

/**
 * Whether the step scans whatever there is to rewrite: the last scan was RECLAIM_STRAY_MS ago or
 * more, and it's stale for a read by id or a clone, with packs listed since its set or marks it
 * hasn't looked at.
 */
function scanFirst(sql: SqlStorage, now: number): boolean {
  if (now < PacksSql.selectScannedAt(sql) + RECLAIM_STRAY_MS) return false;
  const reach = PacksSql.selectReach(sql);
  return (
    marksUnscanned(sql) ||
    (reach !== undefined && PacksSql.selectMaxSeq(sql) > reach.seq)
  );
}

/** A pack key under the repository's prefix, new. */
const newKey = (repoId: number, now: number): string =>
  `${storageKey(repoId)}/${String(now)}-${crypto.randomUUID()}.pack`;

/**
 * packs/reclaim: start the step that's due as a Container job, one engine call. Never throws: a
 * start that fails ends its job refused, and reclaim is tried again after RECLAIM_RETRY_MS.
 */
async function reclaim(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const wanted = PacksSql.selectWork(sql, "reclaim");
  if (wanted === undefined) return;
  if (wanted > Date.now()) {
    stepAt(sql, wanted);
    return;
  }
  // An old pack was put back (the update's guard): nothing more until a person restarts clean-up,
  // but a removal someone asks for. The mark stays, and the restart sends this again.
  if (GuardSql.stopped(sql)) return;
  // Before the copy: a running rewrite's swap reads the roots it was started with.
  if (PacksSql.selectJobRunning(sql)) return;
  // A repack due goes between reclaim's jobs. They share one slot, and reclaim's message is
  // queued first after every job (afterJob), so a repository with reclaim to do never repacked:
  // githost/githost gained 2.4 packs a minute while rewrites took one pack each (2026-12-17). The
  // mark stays; the repack's swap, or its finding nothing to merge, sends this again. Only while
  // its message is queued: a mark whose message is gone would wait here for a repack that never runs.
  if (
    PacksSql.selectWork(sql, "repack") !== undefined &&
    QueueSql.pending(sql, "packs/repack") &&
    PacksSql.selectLastEndedKind(sql) !== "repack"
  )
    return;
  // Before the copy too: a pack listed after this may hold what the copy's roots miss, so a scan's
  // set vouches only for packs up to here (selectReadable).
  const seq = PacksSql.selectMaxSeq(sql);
  const copied =
    context.entity.state === "live" ? await copyRoots(context) : null;
  // The roots are still being brought up to date: the next page of them, in a message of its own.
  if (copied?.done === false) {
    stepAt(sql, Date.now());
    return;
  }
  const asked = copied?.asked ?? null;
  const now = Date.now();
  // Decided again: a check may have been asked for, or the repository deleted, during the copy.
  const started = context.storage.transactionSync(() => {
    const due = PacksSql.selectWork(sql, "reclaim");
    if (due === undefined) return undefined;
    if (due > now) {
      stepAt(sql, due);
      return undefined;
    }
    // One job at a time: its swap sends this again (afterJob).
    if (PacksSql.selectJobRunning(sql)) return undefined;
    PacksSql.clearWork(sql, "reclaim");
    if (context.entity.state !== "live") return undefined;
    // The roots object in force and the change since (syncRoots): what the engine walks from.
    const roots = jobRoots(sql, context.entity.repoId);
    if (roots === undefined) {
      markReclaim(sql, now + RECLAIM_RETRY_MS);
      return undefined;
    }
    const { count, visible } = roots;
    if (count > MAX_ROOTS) {
      console.warn(
        `packs: r${String(context.entity.repoId)} has ${String(count)} roots, more than a job takes (${String(MAX_ROOTS)}): not reclaimed`,
      );
      return undefined;
    }
    const packs = PacksSql.select(sql);
    // Grown with what the job reads, as the Engine DO works it out from the same Sizing (startJob's
    // bytes): a flat 30 minutes refused every scan of githost/githost just before it ended.
    const deadline =
      now + jobDeadlineMs(packs.reduce((n, p) => n + p.bytes, 0));
    let collect = PacksSql.selectCollect(sql);
    const stale = collect === undefined ? undefined : staleOf(packs, collect);
    if (collect !== undefined && stale !== undefined) {
      // A repack merged the pack, or a pack older than it, meanwhile: what its rewrite stored goes.
      for (const k of [
        collect.key,
        ...collect.extras,
        ...(collect.kept === undefined ? [] : [collect.kept]),
      ])
        PacksSql.insertGarbage(sql, k, stale, now);
      PacksSql.setCollect(sql, undefined);
      collect = undefined;
    }
    // A scan due for reads by id goes ahead of a rewrite: on a repository where a root moves every
    // minute or two, a rewrite's swap is refused again and again (a root moved: collected again),
    // and a scan that waited for nothing left to rewrite would never run, leaving the reachable set
    // in force hours old (githost#28). A scan drops nothing and judges against its own snapshot, so
    // it may go between a rewrite's collects; at most one every RECLAIM_STRAY_MS, so rewrites keep
    // their turns.
    const pick = scanFirst(sql, now)
      ? undefined
      : (collect?.pick ?? pickOf(sql, context.entity.repoId));
    // The first replacement since the update is recorded, and waits out its day: no rewrite of a
    // guarded pack before then. A scan drops nothing, and goes as ever.
    const waits = pick === undefined ? undefined : guardWait(sql, pick);
    if (waits !== undefined && waits > now) {
      PacksSql.setWork(sql, "reclaim", waits);
      stepAt(sql, waits);
      return undefined;
    }
    // The roots object lists the visible first (rootsBody): the engine keeps apart what only the
    // rest reach.
    const hidden = packs.filter((p) => p.hidden).map((p) => p.key);
    const split = { visible, hidden };
    // A scan's reachable set (readable.rs), garbage unless its swap puts it in force.
    const reach =
      pick === undefined
        ? {
            key: `${storageKey(context.entity.repoId)}/${String(now)}-${crypto.randomUUID()}.reach`,
            seq,
          }
        : null;
    if (reach !== null)
      PacksSql.insertGarbage(
        sql,
        reach.key,
        "a scan's reachable set",
        deadline,
      );
    const job: Job =
      pick === undefined
        ? {
            kind: "scan",
            ...roots.job,
            ...split,
            ...(reach === null ? {} : { reach: reach.key }),
          }
        : {
            kind: "rewrite",
            pack: pick,
            ...roots.job,
            key: collect?.key ?? newKey(context.entity.repoId, now),
            extra: newKey(context.entity.repoId, now),
            extraKept: newKey(context.entity.repoId, now),
            kept: collect?.kept ?? newKey(context.entity.repoId, now),
            ...split,
          };
    const def: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: job.kind,
      inputs: pick === undefined ? [] : [pick],
      outputKey: job.kind === "rewrite" ? job.key : null,
      startedAt: now,
      deadline,
      reach,
    };
    PacksSql.insertJob(sql, def);
    // This scan answers what was asked before its roots were copied, and nothing asked since.
    // And the marks made before its roots were copied, and none since.
    if (
      job.kind === "scan" &&
      copied !== null &&
      PacksSql.selectWork(sql, MARKED) !== undefined &&
      PacksSql.selectWorkCursor(sql, MARKED) === copied.marked
    )
      PacksSql.setWorkCursor(sql, MARKED, scanCursor(def.jobId));
    if (job.kind === "scan" && unanswered(sql) && askedOf(sql) === asked)
      PacksSql.setWorkCursor(sql, ASKED, def.jobId);
    OrphansOps.noteWriter(sql, now);
    if (job.kind === "rewrite") {
      // Kept until the swap: a lost start or report starts the same job again, by key.
      PacksSql.setCollect(sql, {
        pick: job.pack,
        key: job.key,
        extras: collect?.extras ?? [],
        older: collect?.older ?? olderThan(packs, job.pack),
        ...(job.kept === undefined ? {} : { kept: job.kept }),
      });
    }
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: def.jobId },
      { priority: stepPriority(sql), scheduled: def.deadline },
    );
    return { def, job, packs };
  });
  if (started === undefined) return;
  const { def, job, packs } = started;
  try {
    await noteRootsSent(context, def.jobId, job);
    const granted = await grantFor(context, "job", null, packs);
    const accepted = await context.ports.engine.startJob({
      ...granted,
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: def.jobId,
      job,
    });
    context.storage.transactionSync(() => {
      PacksSql.dropForgotten(sql, accepted.forgotten);
    });
  } catch (error) {
    const at = Date.now();
    context.storage.transactionSync(() => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `packs: ${def.kind} ${def.jobId} of r${String(context.entity.repoId)} not started: ${message}`,
      );
      PacksSql.endJob(sql, def.jobId, "refused", "not started: " + message);
      markReclaim(sql, at + RECLAIM_RETRY_MS);
      // A build or a removal's look that found this job running goes now.
      SearchOps.afterJob(sql, at);
      RemovalOps.afterJob(sql, at);
    });
  }
}

/** A scan's swap: pack_live for the packs still listed, and a rewrite due if one is. */
function swapScan(
  sql: SqlStorage,
  repoId: number,
  job: PacksSql.JobVal,
  value: ScanResult,
  now: number,
): void {
  const packs = PacksSql.select(sql);
  const listed = new Set(packs.map((p) => p.key));
  const hidden = new Set(packs.filter((p) => p.hidden).map((p) => p.key));
  // An engine from before the split says nothing of what's hidden: a hidden pack is then taken to
  // hold only what it should, and a pack that isn't, nothing it shouldn't. Its scan clears only a
  // refused ref's marks (unreachable, so it sees them), never a deletion's or a move's.
  const split = value.split === true;
  const clear =
    marksClear(sql, job.jobId) &&
    (split || PacksSql.selectWork(sql, MARKED) === undefined);
  PacksSql.replaceLive(
    sql,
    value.packs
      .filter((p) => listed.has(p.key))
      .map((p) => ({
        ...p,
        hidden: split ? (p.hidden ?? 0) : hidden.has(p.key) ? p.live : 0,
      })),
    now,
    clear,
  );
  if (clear && PacksSql.select(sql).every((p) => p.stray === undefined))
    PacksSql.clearWork(sql, MARKED);
  // This scan looked at every marking so far: what it couldn't clear waits for a rewrite or a move.
  else if (clear && PacksSql.selectWork(sql, MARKED) !== undefined)
    PacksSql.setWorkCursor(sql, MARKED, MARKS_SCANNED);
  PacksSql.setScannedAt(sql, now);
  adoptReach(sql, job, value.reach, now);
  if (askedOf(sql) === job.jobId) PacksSql.setWorkCursor(sql, ASKED, SCANNED);
  PacksSql.endJob(sql, job.jobId, "swapped", null);
  next(sql, repoId, now);
}

/**
 * A scan's reachable set, in force from its swap: what a read by id is checked against from then
 * on (selectReadable), the one it replaces garbage. Only one the job asked for, and never one older
 * than the set in force. An engine from before it stores none, and the set in force stays.
 */
function adoptReach(
  sql: SqlStorage,
  job: PacksSql.JobVal,
  reported: string | undefined,
  now: number,
): void {
  const reach = job.reach;
  if (reach === null || reach === undefined || reported !== reach.key) return;
  const current = PacksSql.selectReach(sql);
  if (current !== undefined && current.seq > reach.seq) return;
  PacksSql.deleteGarbage(sql, [reach.key]);
  if (current !== undefined && current.key !== reach.key)
    PacksSql.insertGarbage(sql, current.key, "a reachable set replaced", now);
  PacksSql.setReach(sql, reach, now);
}

/**
 * A rewrite's swap. Its pack left the list (a repack merged it): what it stored goes. A root moved
 * while it ran: collected again, at once. Else the output replaces the pack in place, the extras
 * are listed after the rest (holding only what the old pack alone held, so none overlaps), and the
 * old pack is garbage, forgotten by every engine from the next grant on. `wrong`: the roots the list
 * it walked from has wrong (wrongRoots); with any, the old pack stays, the list is seeded again, and
 * the rewrite is collected again from that. Undefined, they weren't checked: collected again too.
 * → whether it swapped, for the caller's repack check.
 */
function swapRewrite(
  sql: SqlStorage,
  repoId: number,
  job: PacksSql.JobVal,
  value: RewriteResult,
  wrong: readonly string[] | undefined,
  now: number,
): boolean {
  const [pick] = job.inputs;
  const kept = value.kept ?? null;
  const stored = [
    value.key,
    ...value.extras.map((x) => x.key),
    ...(kept === null ? [] : [kept.key]),
  ];
  const collect = PacksSql.selectCollect(sql);
  const stale =
    pick === undefined
      ? "its pack left the list"
      : collect === undefined || collect.pick !== pick
        ? "its collect record is gone"
        : staleOf(PacksSql.select(sql), collect);
  if (pick === undefined || stale !== undefined) {
    const why = stale ?? "its pack left the list";
    for (const k of stored) PacksSql.insertGarbage(sql, k, why, now);
    PacksSql.setCollect(sql, undefined);
    PacksSql.endJob(sql, job.jobId, "refused", why);
    markReclaim(sql, now);
    return false;
  }
  if (value.key !== job.outputKey) {
    for (const k of stored)
      PacksSql.insertGarbage(sql, k, "a rewrite stored another key", now);
    PacksSql.endJob(
      sql,
      job.jobId,
      "refused",
      "the engine stored " + value.key,
    );
    markReclaim(sql, now + RECLAIM_RETRY_MS);
    return false;
  }
  const moved = rootsChanged(sql, repoId);
  if (moved || wrong === undefined || wrong.length > 0) {
    PacksSql.setCollect(sql, {
      pick,
      key: value.key,
      extras: value.extras.map((x) => x.key),
      older: collect?.older,
      ...(collect?.kept === undefined ? {} : { kept: collect.kept }),
    });
    PacksSql.endJob(
      sql,
      job.jobId,
      "refused",
      moved
        ? "a root moved during the rewrite: collected again"
        : wrong === undefined
          ? "its roots weren't checked: collected again"
          : "its list of roots was wrong: built again, and collected again",
    );
    const listWrong = wrong !== undefined && wrong.length > 0;
    if (listWrong) {
      console.error(
        `packs: r${String(repoId)}'s list of roots was wrong before a rewrite of ${pick} (${String(wrong.length)} or more, ${wrong.slice(0, 3).join(", ")}): nothing was dropped, and the list is built again`,
      );
      PacksSql.dropRootsBase(sql, now);
    }
    // A list wrong again at once would be a fault of the queries' own: not a job a minute for it.
    markReclaim(sql, now + (listWrong ? RECLAIM_RETRY_MS : RECLAIM_COLLECT_MS));
    return false;
  }
  const guard = guardSwap(sql, pick, value, now);
  if (guard !== undefined) {
    if ("held" in guard) {
      for (const k of stored)
        PacksSql.insertGarbage(sql, k, "a rewrite held for a person", now);
      PacksSql.setCollect(sql, undefined);
      GuardSql.hold(sql, pick, guard.held, now);
      PacksSql.endJob(sql, job.jobId, "refused", "held: " + guard.held);
      console.error(
        `packs: r${String(repoId)}'s rewrite of ${pick} is held for a person: ${guard.held}`,
      );
      next(sql, repoId, now);
    } else {
      // Collected again once the day is out: what it stored stays for then.
      PacksSql.setCollect(sql, {
        pick,
        key: value.key,
        extras: value.extras.map((x) => x.key),
        older: collect?.older,
        ...(collect?.kept === undefined ? {} : { kept: collect.kept }),
      });
      PacksSql.endJob(
        sql,
        job.jobId,
        "refused",
        `the first replacement since the update waits a day, until ${new Date(guard.until).toISOString()}`,
      );
      PacksSql.setWork(sql, "reclaim", guard.until);
      stepAt(sql, guard.until);
    }
    return false;
  }
  // Asked to keep apart what only kept roots reach, by an engine that didn't (one from before
  // it): the output may hold it, so it's marked until a scan says otherwise.
  const unsplit = collect?.kept !== undefined && value.kept === undefined;
  if (value.objects > 0) {
    PacksSql.replaceInPlace(sql, pick, value, kept !== null);
    if (unsplit) {
      PacksSql.markUnknown(sql, "all");
      // In doubt what the output holds: no cover vouches for it either (rev-auth).
      CoverOps.dropAll(sql, "a rewrite in doubt of what it kept", now);
    }
  } else {
    PacksSql.deletePack(sql, pick);
    PacksSql.insertGarbage(sql, value.key, "the rewrite kept nothing", now);
  }
  for (const x of [
    // What only kept roots newly reach is listed hidden, as the kept pack is (clone-carries.md).
    ...value.extras.map((p) => ({ ...p, hidden: p.hidden === true })),
    ...(kept === null ? [] : [{ ...kept, hidden: true }]),
  ])
    PacksSql.insert(
      sql,
      {
        key: x.key,
        objects: x.objects,
        bytes: x.bytes,
        agent: "githost",
        cut: null,
        merged: [pick],
        // An extra holds what roots that moved during the rewrite reach, kept roots' perhaps: a
        // clone isn't given it until a scan says it may be. The hidden output is marked too, until
        // a scan finds no visible root reaches into it (a kept tip restored, or a branch made at
        // its parent, while the rewrite ran): marked, a fetch's grant lists it (packsFor).
        stray: [PacksSql.UNKNOWN_TIP],
        ...(x.hidden ? { hidden: true } : {}),
      },
      // Only what the old pack alone held.
      {
        kind: "counted",
        duplicates: 0,
        against: PacksSql.select(sql).map((p) => p.key),
      },
      now,
    );
  // A scan soon, to clear the hidden output's mark. Until it does, planClone streams no whole clone
  // (a marked hidden pack), so a clone is served by the cover, or the engine when none is ready.
  if (kept !== null || value.extras.some((x) => x.hidden === true))
    noteMarked(sql, now);
  retire(sql, pick, "rewritten", now);
  PacksSql.addForget(sql, pick);
  // A push the engine checked against the old pack is refused as stale (git-receive).
  PacksSql.addRewritten(sql, pick);
  // What only the old pack held is no longer served: nor cached.
  PacksSql.bumpCacheEpoch(sql);
  PacksSql.setCollect(sql, undefined);
  PacksSql.endJob(sql, job.jobId, "swapped", null);
  next(sql, repoId, now);
  return true;
}

/** Whether someone waits for a removal they asked for (askReclaim): the update's guard holds none. */
const removalAsked = (sql: SqlStorage): boolean =>
  PacksSql.selectWork(sql, ASKED) !== undefined;

/**
 * When a rewrite of `pick` may next swap, under the update's guard: undefined for a pack it doesn't
 * guard, while a removal is asked, or once the first replacement's day is out.
 */
function guardWait(sql: SqlStorage, pick: string): number | undefined {
  if (removalAsked(sql) || GuardSql.selectGuarded(sql, pick) === undefined)
    return undefined;
  const at = GuardSql.selectState(sql)?.firstAt ?? null;
  return at === null ? undefined : at + GUARD_FIRST_MS;
}

/**
 * The update's guard on a rewrite of `pick` about to swap: undefined to go ahead; `held` with why
 * when it would drop clearly more than the last scan before the update judged unneeded (all of a
 * pack listed hidden; never scanned and not hidden, more than GUARD_MARGIN_MIN); else `until` when the repository's first replacement is
 * waiting out its day (recorded now, if it's the first).
 */
function guardSwap(
  sql: SqlStorage,
  pick: string,
  value: RewriteResult,
  now: number,
): { readonly held: string } | { readonly until: number } | undefined {
  const guarded = GuardSql.selectGuarded(sql, pick);
  if (guarded === undefined || removalAsked(sql)) return undefined;
  const out =
    (value.objects > 0 ? value.bytes : 0) +
    value.extras.reduce((n, x) => n + x.bytes, 0) +
    (value.kept === undefined || value.kept === null ? 0 : value.kept.bytes);
  const dropped = Math.max(0, guarded.bytes - out);
  // What it judged unneeded, or, for a pack listed hidden, all of it: such a pack holds only what
  // hidden roots reach, and when a kept tip's window ends, or a draft or decision goes, in the
  // ordinary way, what they alone reached goes with it. A visible pack keeps the comparison
  // (architect): a log that left out a whole kind of hidden root would drop from those too, and is
  // held. The trade: a fault that dropped what only hidden roots reach from a hidden pack isn't held
  // here. That's acceptable only while a replaced pack is kept GUARD_KEEP_MS and can be put back
  // (platform-head); shorten that keep, or drop it, and this allowance has to go too.
  const judged =
    guarded.unreachable === null && guarded.onlyHidden === null
      ? null
      : (guarded.unreachable ?? 0) +
        (guarded.duplicates ?? 0) +
        (guarded.onlyHidden ?? 0);
  const allowed =
    (judged ?? 0) + Math.max(GUARD_MARGIN_MIN, Math.floor((judged ?? 0) / 10));
  const changed = GuardSql.countReplaced(sql, guarded.scannedAt ?? 0);
  // A person let it go (POST /packs/guard): what it drops they've seen.
  if (dropped > allowed && guarded.releasedAt === null)
    return {
      held: `it would drop ${String(dropped)} of the pack's ${String(guarded.bytes)} bytes, where the last scan before the update judged ${judged === null ? "nothing (it had never scanned it)" : String(judged)} unneeded; ${String(changed)} branches or tags were deleted or force-pushed since that scan`,
    };
  const state = GuardSql.selectState(sql);
  if (state === undefined) return undefined;
  if (state.firstAt === null) {
    GuardSql.setFirst(
      sql,
      { pack: pick, bytes: guarded.bytes, dropped, judged, changed },
      now,
    );
    return { until: now + GUARD_FIRST_MS };
  }
  const until = state.firstAt + GUARD_FIRST_MS;
  if (now < until) return { until };
  // The day out, the rewrite ran again from the start: what a person reads is what replaced it.
  if (state.first?.pack === pick && state.first.then === undefined)
    GuardSql.setFirstThen(sql, dropped, now);
  return undefined;
}

/**
 * A replaced pack to garbage (a rewrite's, or a repack's input): collected after the grace, or, one
 * the update's guard keeps (listed at the update), a week after its first replacement, unless a
 * removal is asked, which sends kept packs on as if never kept.
 */
function retire(
  sql: SqlStorage,
  key: string,
  reason: string,
  now: number,
): void {
  PacksSql.insertGarbage(sql, key, reason, now);
  if (GuardSql.selectGuarded(sql, key) === undefined) return;
  GuardSql.setReplaced(sql, key, now);
  if (!removalAsked(sql)) GuardSql.keep(sql, key, now + GUARD_KEEP_MS);
}

/**
 * packs/revive: the engine asked to lift the tombstones of the packs being put back (putBack), whose
 * keys a rewrite's forget tombstoned. Each is listed once the engine says it lifted its tombstone,
 * never before: listed while an engine still holds the tombstone, every job and tail reading it would
 * fail. An engine from before /revive says none, and this asks again, from REVIVE_FIRST_MS doubling
 * to REVIVE_MAX_MS, until the new engine answers. Must not be lost: the packs wait on it, with
 * clean-up stopped. One call.
 */
interface ReviveMessage {
  readonly type: "packs/revive";
  /** The asks before this one that left a pack waiting. */
  readonly failures: number;
}

const REVIVE_FIRST_MS = 60_000;
const REVIVE_MAX_MS = 3_600_000;

/** Why `key` can't be put back now, or undefined. In the caller's transaction. */
function putBackRefused(
  sql: SqlStorage,
  key: string,
  now: number,
): string | undefined {
  const guarded = GuardSql.selectGuarded(sql, key);
  if (guarded?.replacedAt === null || guarded === undefined)
    return "it isn't a pack the update's guard keeps";
  if (PacksSql.select(sql).some((p) => p.key === key))
    return "it's listed already";
  const removal = GuardSql.selectState(sql)?.removalAt ?? null;
  if (removal !== null && removal >= guarded.replacedAt)
    return "a removal was asked for after it was replaced: it may hold what was removed";
  const at = PacksSql.selectGarbageAt(sql, key);
  if (at === undefined) return "it's deleted already";
  if (at <= now - PacksSql.COLLECT_GRACE_MS)
    return "its week is out: it may be being deleted";
  return undefined;
}

/**
 * Put back a pack the update's guard keeps (an administrator's POST /packs/guard): clean-up stopped in
 * this repository at once, until a person restarts it, so nothing else goes while they look; the pack
 * listed again as it was once the engine has lifted its tombstone (packs/revive). → why not, or
 * undefined when it's on its way back. Only while it's kept: a pack whose week is out may be being
 * deleted, and one replaced before a removal someone asked for may hold what was removed (a removal
 * sends the kept packs on, so it's past its week too; checked apart all the same).
 */
function putBack(
  sql: SqlStorage,
  key: string,
  now: number,
): string | undefined {
  if (PacksSql.selectReviving(sql).includes(key))
    return "it's being put back already";
  const refused = putBackRefused(sql, key, now);
  if (refused !== undefined) return refused;
  PacksSql.addReviving(sql, key);
  GuardSql.stop(
    sql,
    `${key} is being put back: listed once the engine says it will fetch it again`,
    now,
  );
  QueueSql.enqueue<ReviveMessage>(
    sql,
    { type: "packs/revive", failures: 0 },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
  return undefined;
}

/** `key` listed again as it was, its tombstone lifted (revive). In the caller's transaction. */
function listBack(sql: SqlStorage, key: string, now: number): void {
  PacksSql.dropRevived(sql, [key]);
  const refused = putBackRefused(sql, key, now);
  const guarded = GuardSql.selectGuarded(sql, key);
  if (refused !== undefined || guarded === undefined) {
    // A removal asked for, or its week out, while the engine was asked: it stays gone.
    GuardSql.stop(
      sql,
      `${key} wasn't put back: ${refused ?? "unguarded"}`,
      now,
    );
    return;
  }
  PacksSql.deleteGarbage(sql, [key]);
  PacksSql.insert(
    sql,
    {
      key,
      objects: guarded.objects,
      bytes: guarded.bytes,
      agent: "githost",
      cut: null,
      merged: null,
      // What it holds no ref may reach, as far as anything listed says: no clone is given it whole
      // until a scan has looked.
      stray: [PacksSql.UNKNOWN_TIP],
      ...(guarded.hidden ? { hidden: true } : {}),
    },
    // Its objects are mostly in what replaced it: a merge takes it in again.
    { kind: "counted", duplicates: guarded.objects, against: [] },
    now,
  );
  PacksSql.dropForgotten(sql, [key]);
  PacksSql.bumpCacheEpoch(sql);
  GuardSql.putBack(sql, key);
  GuardSql.stop(sql, `${key} was put back`, now);
}

/** packs/revive (ReviveMessage): one ask of the engine for every pack being put back. */
async function revive(
  context: Repo.Context,
  message: ReviveMessage,
): Promise<void> {
  const { sql } = context;
  const keys = PacksSql.selectReviving(sql);
  if (keys.length === 0) return;
  let revived: readonly string[] = [];
  let failed: string | undefined;
  try {
    const granted = await grantFor(context, "job", null, PacksSql.select(sql));
    const answer = await context.ports.engine.revive({
      ...granted,
      revive: keys,
    });
    revived = answer.revived;
    context.storage.transactionSync(() => {
      PacksSql.dropForgotten(sql, answer.forgotten);
    });
  } catch (error) {
    failed = error instanceof Error ? error.message : String(error);
  }
  const now = Date.now();
  context.storage.transactionSync(() => {
    for (const key of keys.filter((k) => revived.includes(k)))
      listBack(sql, key, now);
    const left = PacksSql.selectReviving(sql);
    if (left.length === 0) return;
    const failures = message.failures + 1;
    console.warn(
      `packs: r${String(context.entity.repoId)} ${left.join(", ")} not put back yet: ${failed ?? "the engine lifted no tombstone (one from before /revive)"}; asked again (${String(failures)} so far)`,
    );
    QueueSql.enqueue<ReviveMessage>(
      sql,
      { type: "packs/revive", failures },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled:
          now + Math.min(REVIVE_MAX_MS, REVIVE_FIRST_MS * 2 ** (failures - 1)),
      },
    );
  });
}

/**
 * Clean-up started again after a pack was put back: reclaim and collect go as they were due. → why
 * not, or undefined when it's started: never while a pack is still being put back.
 */
function restart(sql: SqlStorage, now: number): string | undefined {
  const reviving = PacksSql.selectReviving(sql);
  if (reviving.length > 0)
    return `${reviving.join(", ")} is still being put back: the engine hasn't said it will fetch it again`;
  if (!GuardSql.restart(sql)) return "clean-up isn't stopped";
  markReclaim(sql, now);
  CollectOps.rearm(sql, now);
  return undefined;
}

/** The update's guard as an administrator reads it (Packs.ReclaimState's guard), or null where there's none. */
function guardState(sql: SqlStorage): Packs.ReclaimGuard | null {
  const state = GuardSql.selectState(sql);
  if (state === undefined) return null;
  const iso = (ms: number | null): string | null =>
    ms === null ? null : new Date(ms).toISOString();
  const kept = GuardSql.selectKept(sql);
  return {
    since: new Date(state.since).toISOString(),
    first:
      state.first === null || state.firstAt === null
        ? null
        : {
            pack: state.first.pack,
            bytes: state.first.bytes,
            dropped: state.first.dropped,
            judged: state.first.judged,
            changed: state.first.changed,
            at: new Date(state.firstAt).toISOString(),
            until: new Date(state.firstAt + GUARD_FIRST_MS).toISOString(),
            replaced:
              state.first.then === undefined
                ? null
                : {
                    dropped: state.first.then.dropped,
                    at: new Date(state.first.then.at).toISOString(),
                  },
          },
    held: GuardSql.selectHeld(sql).map((h) => ({
      pack: h.key,
      why: h.why,
      at: new Date(h.at).toISOString(),
    })),
    kept_packs: kept.packs,
    kept_bytes: kept.bytes,
    removal_at: iso(state.removalAt),
    stopped:
      state.stoppedAt === null
        ? null
        : {
            why: state.stopped ?? "",
            at: new Date(state.stoppedAt).toISOString(),
          },
  };
}

/** Packs reclaim's state lists (the gateway's RECLAIM_STATE_LIST); the totals count them all. */
const RECLAIM_STATE_LIST = 200;

/**
 * Reclaim's state (RepoDomain GET /packs/reclaim, an administrator's through api): what the
 * repository stores against what it holds, and what reclaim does next, or why it does nothing: a
 * job under way, a rewrite to collect again, the last step's refusal, or reclaimPick's verdict
 * with its numbers. Local SQL only.
 */
function state(sql: SqlStorage, repoId: number): Packs.ReclaimState {
  const listed = PacksSql.selectReclaimPacks(sql, RECLAIM_STATE_LIST);
  const iso = (ms: number | undefined): string | null =>
    ms === undefined || ms <= 0 ? null : new Date(ms).toISOString();
  const job = PacksSql.selectRunningKind(sql);
  const collect = PacksSql.selectCollect(sql);
  const last = PacksSql.selectLastReclaimJob(sql);
  const error =
    last?.state === "refused" && last.lastError !== null
      ? last.lastError
      : null;
  const verdict = verdictOf(sql, repoId);
  const guarded = GuardSql.selectState(sql);
  const why =
    guarded?.stoppedAt != null
      ? `clean-up is stopped until a person restarts it: ${guarded.stopped ?? ""}`
      : job !== undefined
        ? `a ${job} job is under way`
        : collect !== undefined
          ? `the rewrite of ${collect.pick} is collected again on its next start`
          : error !== null
            ? `the last step was refused: ${error}`
            : verdict.key !== undefined
              ? `next rewrites ${verdict.key}: ${verdict.why}`
              : unanswered(sql)
                ? "next scans for what was removed since the last scan began"
                : verdict.why;
  return {
    packs: listed.packs,
    packs_total: listed.total,
    bytes_total: listed.bytes,
    live_total: listed.live,
    scanned_at: iso(PacksSql.selectScannedAt(sql)),
    due_at: iso(PacksSql.selectWork(sql, "reclaim")),
    job: job ?? null,
    collect:
      collect === undefined ? null : { pick: collect.pick, key: collect.key },
    cap: REPACK_MAX_BYTES,
    error,
    why,
    guard: guardState(sql),
  };
}

/**
 * A reclaim job refused (its engine failed, or its deadline passed): tried again later, from a roots
 * object stored anew, which reads every root once: at most every RECLAIM_RETRY_MS, while jobs fail.
 */
function refused(sql: SqlStorage, now: number): void {
  PacksSql.distrustRootsBase(sql, now);
  markReclaim(sql, now + RECLAIM_RETRY_MS);
}

export type { ReviveMessage };
export {
  GUARD_FIRST_MS,
  GUARD_KEEP_MS,
  GUARD_MARGIN_MIN,
  MAX_ROOTS,
  putBack,
  restart,
  revive,
  REVIVE_FIRST_MS,
  noteRootsSent,
  retire,
  RECLAIM_STATE_LIST,
  state,
  RECLAIM_EVERY_MS,
  RECLAIM_STRAY_MS,
  RECLAIM_RETRY_MS,
  RECLAIM_COLLECT_MS,
  afterJob,
  askReclaim,
  settled,
  stepPriority,
  copyRoots,
  rootsChanged,
  wrongRoots,
  foldLong,
  jobRoots,
  markReclaim,
  noteHidden,
  noteExpired,
  noteMerged,
  noteReclaim,
  noteStray,
  reclaim,
  ROOT_LINE,
  ROOT_QUERIES,
  STAYING_QUERIES,
  refused,
  rootsBody,
  swapRewrite,
  swapScan,
};
