// A clone's cover (program design/clone-cover.md): when a full clone can't stream the live packs as
// they are (planClone: too many, a duplicate, a stray tip), the engine builds one pack of everything
// the advertised refs reach, once, as a Container job into R2, and every full clone streams it with
// the packs listed since (planStream from its heads) through concat. No clone builds a pack of its
// own, and a clone that waits for one is told so every few seconds (git-routes.ts, the line stream).
//
// 1. ask: a full clone finds no cover it can use. One is recorded, running, of the advertised oids
//    as they are now (its heads), with the live keys and ref_log's seq, and packs/cover is sent. One
//    is built at a time: a second clone waits on the first's.
// 2. packs/cover: its roots (the heads) stored and its job started on EngineDomain, 2 calls. Its own
//    slot, not the pack jobs' one: a clone mustn't wait behind a reclaim's rewrite.
// 3. The report comes back on githost-pack-jobs as every job's does (jobs-ops recordReport finds
//    no pack job of its id and hands it here), and packs/cover-swap makes it the ready cover, the
//    one before it garbage. Whoever waits on it is woken (wait).
// 4. covered: a full clone streams [cover, ...since] while every pack it was built from is still
//    live (so the packs listed since were counted against them: no object twice) and no ref has
//    moved away since its roots were read (so it holds nothing no ref reaches: clone-carries.md).
//    Otherwise it's dropped, its key garbage, and the next clone asks for another.
import {
  concatBytes,
  type Job,
  type PackJobReport,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import { packsFor } from "./readable-ops.ts";
import * as GitSql from "../git/git-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as CoverSql from "./cover-sql.ts";
import { JOB_DEADLINE_MS } from "./jobs.ts";
import * as PacksSql from "./packs-sql.ts";
import { MAX_STREAM_PACKS, objectsOf, planStream } from "./plan.ts";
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

/** Ended covers whose rows stay, for what the last ones say. */
const COVERS_KEPT = 8;

/** A roots line: an oid and a newline (reclaim's ROOT_LINE). */
const ROOT_LINE = 41;

/** What a full clone streams instead of the live packs: the cover, then the packs listed since. */
interface Covered {
  readonly cover: CoverSql.Cover & {
    readonly objects: number;
    readonly bytes: number;
  };
  readonly since: readonly PacksSql.Val[];
}

/**
 * The ready cover and the live packs listed since that together hold everything `wants` reach, or
 * undefined. A cover that a pack it was built from has left, or that a ref has moved away from
 * since, is dropped here. Reads, and that one write, in the caller's transaction.
 */
function covered(
  sql: SqlStorage,
  packs: readonly PacksSql.Val[],
  wants: readonly string[],
  now: number,
): Covered | undefined {
  const cover = CoverSql.selectCoverReady(sql);
  if (cover === undefined || cover.objects === null || cover.bytes === null)
    return undefined;
  const live = new Set(packs.map((p) => p.key));
  const gone = cover.packs.find((k) => !live.has(k));
  const moved =
    gone === undefined ? RefsSql.movedAwaySince(sql, cover.logSeq) : undefined;
  if (gone !== undefined || moved !== undefined) {
    drop(
      sql,
      cover,
      gone !== undefined
        ? `a pack it was built from (${gone}) left the list`
        : `a ref moved away from what it holds: ${moved?.ref ?? "?"} ${moved?.how ?? "moved"}`,
      now,
    );
    return undefined;
  }
  const ready = { ...cover, objects: cover.objects, bytes: cover.bytes };
  const heads = CoverSql.selectCoverHeads(sql, cover.id);
  const held = new Set(heads);
  if (wants.every((w) => held.has(w))) return { cover: ready, since: [] };
  const built = new Set(cover.packs);
  const stream = planStream(
    packs.filter((p) => !built.has(p.key)),
    wants,
    heads,
  );
  if (stream === undefined || stream.packs.length + 1 > MAX_STREAM_PACKS) {
    // Kept, and another built beside it: say why, since a busy repository that does this on every
    // clone builds a whole-history pack each time.
    console.info(
      `packs: cover ${cover.key} not served: ${stream === undefined ? `the ${String(packs.length - built.size)} packs since don't stream from its heads` : `${String(stream.packs.length)} packs since it, more than a clone streams beside it`}`,
    );
    return undefined;
  }
  return { cover: ready, since: stream.packs };
}

/** A cover's concat plan: the grant, the keys, the summed count and the length. */
async function concatOf(
  context: Repo.Context,
  forId: number | null,
  packs: readonly PacksSql.Val[],
  c: Covered,
): Promise<{
  readonly concat: Awaited<ReturnType<typeof grantFor>> & {
    packs: string[];
    objects: number;
  };
  readonly bytes: number;
}> {
  // The cover isn't a live pack: lent to this grant beside them, as a fork head's keys are.
  const granted = await grantFor(context, "fetch", forId, packs, [c.cover.key]);
  return {
    concat: {
      ...granted,
      packs: [c.cover.key, ...c.since.map((p) => p.key)],
      objects: c.cover.objects + objectsOf(c.since),
    },
    bytes: concatBytes([c.cover.bytes, ...c.since.map((p) => p.bytes)]),
  };
}

/**
 * A cover asked for: the one being built, or a new one of the advertised oids as they are now.
 * → its job's id, or undefined when there's nothing to cover (no packs, no refs) or the repository
 * is being deleted. One transaction, no call.
 */
function ask(context: Repo.Context, now: number): string | undefined {
  const { sql, entity } = context;
  return context.storage.transactionSync(() => {
    if (entity.state !== "live") return undefined;
    const building = CoverSql.selectCoverBuilding(sql);
    if (building !== undefined && now < building.deadline)
      return building.jobId;
    // Past its deadline with no swap (its packs/cover-swap lost): failed, and another asked for.
    if (building !== undefined)
      fail(sql, building, "no report by its deadline", now);
    const packs = PacksSql.select(sql);
    if (packs.length === 0) return undefined;
    const heads = [
      ...new Set(
        GitSql.selectAdvertised(sql, entity.repoId, undefined, false).map(
          (r) => r.oid,
        ),
      ),
    ];
    if (heads.length === 0) return undefined;
    const jobId = crypto.randomUUID();
    CoverSql.insertCover(
      sql,
      {
        jobId,
        key: `${storageKey(entity.repoId)}/cover-${String(now)}-${crypto.randomUUID()}.pack`,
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
    return jobId;
  });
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
    const rootsKey = `${storageKey(context.entity.repoId)}/${String(now)}-${crypto.randomUUID()}.roots`;
    PacksSql.insertGarbage(
      sql,
      rootsKey,
      "a job's roots",
      now + JOB_DEADLINE_MS,
    );
    const job: Job = { kind: "cover", rootsKey, key: cover.key };
    // Not the hidden packs, unless a head may reach into one (readable-ops.ts packsFor).
    return { cover, heads, job, packs: packsFor(context, heads) };
  });
  if (started === undefined) return;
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
    const before = CoverSql.selectCoverReady(sql);
    if (before !== undefined) drop(sql, before, "a newer cover is ready", now);
    CoverSql.setCoverReady(sql, cover.id, result.objects, result.bytes);
    CoverSql.pruneCovers(sql, COVERS_KEPT);
    console.info(
      `packs: r${String(context.entity.repoId)} cover ready: ${String(result.objects)} objects, ${String(result.bytes)} bytes, in ${String(now - cover.startedAt)} ms`,
    );
    return true;
  });
  if (ended) wake(message.jobId);
}

/** A cover's report as kept: its answer, or why it failed. */
function resultOf(
  kept: string | null,
): { key: string; objects: number; bytes: number } | string {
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
  return typeof key === "string" &&
    typeof objects === "number" &&
    Number.isSafeInteger(objects) &&
    typeof bytes === "number" &&
    Number.isSafeInteger(bytes)
    ? { key, objects, bytes }
    : "its report doesn't count its objects and bytes";
}

/** Cover `cover` failed: what it may have stored is garbage. In the caller's transaction. */
function fail(
  sql: SqlStorage,
  cover: CoverSql.Cover,
  why: string,
  now: number,
): void {
  console.warn(`packs: cover ${cover.jobId} failed: ${why}`);
  PacksSql.insertGarbage(sql, cover.key, "a cover that failed", now);
  CoverSql.endCover(sql, cover.id, "failed", why);
}

/** Cover `cover` is no longer streamed: its key is garbage. In the caller's transaction. */
function drop(
  sql: SqlStorage,
  cover: CoverSql.Cover,
  why: string,
  now: number,
): void {
  PacksSql.insertGarbage(sql, cover.key, "a cover dropped: " + why, now);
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
  const covers = [
    CoverSql.selectCoverReady(sql),
    CoverSql.selectCoverBuilding(sql),
  ];
  for (const cover of covers) {
    if (cover === undefined) continue;
    drop(sql, cover, why, now);
    if (cover.state !== "ready") queueMicrotask(() => wake(cover.jobId));
  }
}

/** Why the cover job `jobId` didn't make a cover, once it ended; undefined while it runs or if it did. */
function failure(sql: SqlStorage, jobId: string): string | undefined {
  const cover = CoverSql.selectCoverByJob(sql, jobId);
  return cover?.state === "failed" ? (cover.error ?? "failed") : undefined;
}

/** Whether the cover job `jobId` has ended (ready, failed or dropped), or never was. */
function ended(sql: SqlStorage, jobId: string): boolean {
  const cover = CoverSql.selectCoverByJob(sql, jobId);
  return (
    cover === undefined ||
    (cover.state !== "running" && cover.state !== "reported")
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
  Covered,
  PacksCoverMessage as CoverMessage,
  PacksCoverSwapMessage as CoverSwapMessage,
};
export {
  ask,
  concatBytes,
  concatOf,
  covered,
  dropAll,
  ended,
  failure,
  recordReport,
  start,
  swap,
  wait,
};
