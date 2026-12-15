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
import type { Job, RewriteResult, ScanResult } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as DecisionsSql from "../decisions/decisions-sql.ts";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import {
  JOB_DEADLINE_MS,
  type ReclaimMessage,
  type SwapMessage,
} from "./jobs.ts";
import * as PacksSql from "./packs-sql.ts";
import { REPACK_MAX_BYTES, objectsOf, reclaimPick } from "./plan.ts";

/** A scan runs at most this often after a deletion or a forced update (the gateway's). */
const RECLAIM_EVERY_MS = 24 * 3_600_000;
/** A reclaim job that failed or wasn't started is tried again after this. */
const RECLAIM_RETRY_MS = 10 * 60_000;
/**
 * Past this many roots, reclaim doesn't run, rather than walk from part of them (which would drop
 * what the rest reach). Each aspect's roots are one query, so the queries are a fixed number; this
 * bounds their rows, the job's body, and the swap's set (pack_job_roots).
 */
const MAX_ROOTS = 250_000;

const OID = /^[0-9a-f]{40}$/;

/**
 * What everything live is reachable from: the refs and kept tips (with peeled targets), the pull
 * requests' heads, bases and merge commits, the merge queue's heads and groups, and open decisions'
 * heads, each from the aspect that owns it. Sorted, without repeats; undefined past MAX_ROOTS.
 */
function reclaimRoots(sql: SqlStorage): string[] | undefined {
  const all = new Set<string>();
  for (const roots of [
    RefsSql.selectRoots,
    PullsSql.selectRoots,
    MergeQueueSql.selectRoots,
    DecisionsSql.selectRoots,
  ]) {
    for (const oid of roots(sql)) if (OID.test(oid)) all.add(oid);
    if (all.size > MAX_ROOTS) return undefined;
  }
  return [...all].sort();
}

/**
 * Mark reclaim due by `at`: earlier than a mark already set moves it, and sends packs/reclaim for
 * the new time (the one for the later time finds nothing due, or nothing to do).
 */
function markReclaim(sql: SqlStorage, at: number): void {
  const due = PacksSql.selectWork(sql, "reclaim");
  if (due !== undefined && due <= at) return;
  PacksSql.setWork(sql, "reclaim", at);
  QueueSql.enqueue<ReclaimMessage>(
    sql,
    { type: "packs/reclaim" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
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

/** After a job's swap: a reclaim waiting on it goes now (it found the job running). */
function afterJob(sql: SqlStorage, now: number): void {
  const due = PacksSql.selectWork(sql, "reclaim");
  if (due !== undefined)
    QueueSql.enqueue<ReclaimMessage>(
      sql,
      { type: "packs/reclaim" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: Math.max(now, due) },
    );
}

/**
 * The pack the rewrite takes next (reclaimPick), from those under the repository's own prefix: a
 * borrowed pack is its owner's to rewrite.
 */
function pickOf(sql: SqlStorage, repoId: number): string | undefined {
  const own = storageKey(repoId) + "/";
  return reclaimPick(
    PacksSql.selectLive(sql).filter((p) => p.key.startsWith(own)),
    REPACK_MAX_BYTES,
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
  const now = Date.now();
  const started = context.storage.transactionSync(() => {
    const due = PacksSql.selectWork(sql, "reclaim");
    if (due === undefined || due > now) return undefined;
    // One job at a time: its swap sends this again (afterJob).
    if (PacksSql.selectJobRunning(sql)) return undefined;
    PacksSql.clearWork(sql, "reclaim");
    if (context.entity.state !== "live") return undefined;
    const roots = reclaimRoots(sql);
    if (roots === undefined) {
      console.warn(
        `packs: r${String(context.entity.repoId)} has more than ${String(MAX_ROOTS)} roots: not reclaimed`,
      );
      return undefined;
    }
    const packs = PacksSql.select(sql);
    let collect = PacksSql.selectCollect(sql);
    if (collect !== undefined && !packs.some((p) => p.key === collect?.pick)) {
      // A repack merged the pack meanwhile: what its rewrite stored goes.
      for (const k of [collect.key, ...collect.extras])
        PacksSql.insertGarbage(sql, k, "its pack left the list", now);
      PacksSql.setCollect(sql, undefined);
      collect = undefined;
    }
    const pick = collect?.pick ?? pickOf(sql, context.entity.repoId);
    const job: Job =
      pick === undefined
        ? { kind: "scan", roots }
        : {
            kind: "rewrite",
            pack: pick,
            roots,
            key: collect?.key ?? newKey(context.entity.repoId, now),
            extra: newKey(context.entity.repoId, now),
          };
    const def: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: job.kind,
      inputs: pick === undefined ? [] : [pick],
      outputKey: job.kind === "rewrite" ? job.key : null,
      startedAt: now,
      deadline: now + JOB_DEADLINE_MS,
    };
    PacksSql.insertJob(sql, def);
    if (job.kind === "rewrite") {
      PacksSql.setJobRoots(sql, roots);
      // Kept until the swap: a lost start or report starts the same job again, by key.
      PacksSql.setCollect(sql, {
        pick: job.pack,
        key: job.key,
        extras: collect?.extras ?? [],
      });
    }
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: def.jobId },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: def.deadline },
    );
    return { def, job, packs };
  });
  if (started === undefined) return;
  const { def, job, packs } = started;
  try {
    const accepted = await context.ports.engine.startJob({
      ...(await grantFor(context, "job", null, packs)),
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
  const listed = new Set(PacksSql.select(sql).map((p) => p.key));
  PacksSql.replaceLive(
    sql,
    value.packs.filter((p) => listed.has(p.key)),
    now,
  );
  PacksSql.setScannedAt(sql, now);
  PacksSql.endJob(sql, job.jobId, "swapped", null);
  if (pickOf(sql, repoId) !== undefined) markReclaim(sql, now);
}

/**
 * A rewrite's swap. Its pack left the list (a repack merged it): what it stored goes. A root moved
 * while it ran: collected again, at once. Else the output replaces the pack in place, the extras
 * are listed after the rest (holding only what the old pack alone held, so none overlaps), and the
 * old pack is garbage, forgotten by every engine from the next grant on. → whether it swapped, for
 * the caller's repack check.
 */
function swapRewrite(
  sql: SqlStorage,
  repoId: number,
  job: PacksSql.JobVal,
  value: RewriteResult,
  now: number,
): boolean {
  const [pick] = job.inputs;
  const stored = [value.key, ...value.extras.map((x) => x.key)];
  if (pick === undefined || !PacksSql.select(sql).some((p) => p.key === pick)) {
    for (const k of stored)
      PacksSql.insertGarbage(sql, k, "its pack left the list", now);
    PacksSql.setCollect(sql, undefined);
    PacksSql.endJob(sql, job.jobId, "refused", "its pack left the list");
    markReclaim(sql, now);
    return false;
  }
  if (value.key !== job.outputKey) {
    PacksSql.insertGarbage(sql, value.key, "a rewrite stored another key", now);
    PacksSql.endJob(
      sql,
      job.jobId,
      "refused",
      "the engine stored " + value.key,
    );
    markReclaim(sql, now + RECLAIM_RETRY_MS);
    return false;
  }
  const sent = PacksSql.selectJobRoots(sql);
  const roots = reclaimRoots(sql);
  if (roots === undefined || !roots.every((r) => sent.has(r))) {
    PacksSql.setCollect(sql, {
      pick,
      key: value.key,
      extras: value.extras.map((x) => x.key),
    });
    PacksSql.endJob(
      sql,
      job.jobId,
      "refused",
      "a root moved during the rewrite: collected again",
    );
    markReclaim(sql, now);
    return false;
  }
  if (value.objects > 0) PacksSql.replaceInPlace(sql, pick, value);
  else {
    PacksSql.deletePack(sql, pick);
    PacksSql.insertGarbage(sql, value.key, "the rewrite kept nothing", now);
  }
  for (const x of value.extras)
    PacksSql.insert(
      sql,
      {
        key: x.key,
        objects: x.objects,
        bytes: x.bytes,
        duplicates: 0,
        agent: "githost",
        cut: null,
        merged: [pick],
      },
      null,
      now,
    );
  PacksSql.insertGarbage(sql, pick, "rewritten", now);
  PacksSql.addForget(sql, pick);
  // What only the old pack held is no longer served: nor cached.
  PacksSql.bumpCacheEpoch(sql);
  PacksSql.setCollect(sql, undefined);
  PacksSql.endJob(sql, job.jobId, "swapped", null);
  if (pickOf(sql, repoId) !== undefined) markReclaim(sql, now);
  return true;
}

/** A reclaim job refused (its engine failed, or its deadline passed): tried again later. */
function refused(sql: SqlStorage, now: number): void {
  markReclaim(sql, now + RECLAIM_RETRY_MS);
}

export {
  MAX_ROOTS,
  RECLAIM_EVERY_MS,
  RECLAIM_RETRY_MS,
  afterJob,
  markReclaim,
  noteReclaim,
  reclaim,
  reclaimRoots,
  refused,
  swapRewrite,
  swapScan,
};
