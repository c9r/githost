// Code search's index (the gateway's search/consumer.ts indexRepo and search/repo.ts manifest, as a
// pack job on the Repo's own queue): HEAD's branch, as segments the engine builds in R2.
//
// - A build is wanted (pack_work's `index` mark) when a push moves HEAD's branch (noteTip, in the
//   push's transaction, INDEX_DELAY_MS on, so a burst of pushes builds once), and when a query finds
//   the index behind (ask, at most once per SEARCH_ASK_MS).
// - packs/index starts it as a Container job ("index"), like a repack: one pack job at a time per
//   repository, so a build waits for a repack or reclaim step to end (afterJob), and they for it.
//   The engine builds one segment of what changed since the manifest's commit and merges to at most
//   SEARCH_MAX_SEGMENTS (search.rs), so a query reads a bounded number however often the branch moves.
// - Its swap replaces the manifest (compare-and-swap on the commit it built from). Segments it
//   superseded, or a dropped build's own, are pack garbage: packs/collect deletes them after its
//   grace, so a query already reading them finishes.
// - The engine refuses a second build of one repository ("indexing", the gateway's IndexFlight):
//   tried again after BUSY_RETRY_MS. Any other failure: after RETRY_MS, so an engine that keeps
//   failing isn't asked again at once.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { IndexResult } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import {
  JOB_DEADLINE_MS,
  type IndexMessage,
  type SwapMessage,
} from "../packs/jobs.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as OrphansOps from "../packs/orphans-ops.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import * as RemovalOps from "../packs/removal-ops.ts";
import { objectsOf } from "../packs/plan.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as CommitsOps from "./commits-ops.ts";
import * as SearchSql from "./search-sql.ts";

/** pack_work's mark for a wanted build. */
const INDEX = "index";
/** A push's build waits this long, so a burst of pushes builds once. */
const INDEX_DELAY_MS = 10_000;
/** A query that finds the index behind asks for a build at most this often. */
const SEARCH_ASK_MS = 10 * 60_000;
/** The engine was building this repository's index already: tried again after this. */
const BUSY_RETRY_MS = 60_000;
/** A build that failed otherwise: tried again after this. */
const RETRY_MS = 5 * 60_000;

/** HEAD's branch's commit, or undefined when there are no branches. */
function headTip(sql: SqlStorage, defaultBranch: string): string | undefined {
  const head = RefsSql.selectHead(sql, defaultBranch);
  return head === undefined ? undefined : RefsSql.select(sql, head)?.oid;
}

/** Want a build by `at`, and send packs/index for it, unless one is wanted sooner. */
function markIndex(sql: SqlStorage, at: number): void {
  const due = PacksSql.selectWork(sql, INDEX);
  if (due !== undefined && due <= at) return;
  PacksSql.setWork(sql, INDEX, at);
  stepAt(sql, at);
}

/** Have a packs/index run by `at`: one brought forward that ran too early comes back by this. */
function stepAt(sql: SqlStorage, at: number): void {
  QueueSql.ensure<IndexMessage>(
    sql,
    { type: "packs/index" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** A push moved HEAD's branch: a build, a little later. In the push's transaction. */
function noteTip(sql: SqlStorage, now: number): void {
  markIndex(sql, now + INDEX_DELAY_MS);
  // Commit search walks the branch's new commits too.
  CommitsOps.noteTip(sql, now);
}

/**
 * A query reads the index: if it's behind HEAD's branch, ask for a build, at most once per
 * SEARCH_ASK_MS. → the manifest, and whether it's behind. In the caller's transaction.
 */
function ask(
  context: Repo.Context,
  now: number,
): { readonly manifest: SearchSql.Manifest; readonly behind: boolean } {
  const { sql } = context;
  const manifest = SearchSql.select(sql);
  const tip = headTip(sql, context.entity.defaultBranch);
  const behind = tip !== undefined && tip !== manifest.indexed;
  if (
    behind &&
    (manifest.askedAt === undefined || manifest.askedAt + SEARCH_ASK_MS <= now)
  ) {
    SearchSql.setAsked(sql, now);
    markIndex(sql, now);
  }
  return { manifest, behind };
}

/** After a pack job ends: a build that found it running goes now. */
function afterJob(sql: SqlStorage, now: number): void {
  const due = PacksSql.selectWork(sql, INDEX);
  if (due !== undefined)
    QueueSql.ensure<IndexMessage>(
      sql,
      { type: "packs/index" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: Math.max(now, due) },
    );
}

/**
 * packs/index: start the build as a Container job, one engine call. Nothing due yet, the index
 * current, or another pack job running (its end sends this again): nothing. A start that fails ends
 * its job refused, marked again after RETRY_MS. Never throws.
 */
async function index(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const now = Date.now();
  const started = context.storage.transactionSync(() => {
    const due = PacksSql.selectWork(sql, INDEX);
    if (due === undefined) return undefined;
    if (due > now) {
      stepAt(sql, due);
      return undefined;
    }
    if (context.entity.state !== "live" || PacksSql.selectJobRunning(sql))
      return undefined;
    PacksSql.clearWork(sql, INDEX);
    const m = SearchSql.select(sql);
    const tip = headTip(sql, context.entity.defaultBranch);
    if (tip === undefined || tip === m.indexed) return undefined;
    const job: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: "index",
      // The commit it builds from, which its swap compares ("" for none).
      inputs: [m.indexed ?? ""],
      outputKey: null,
      startedAt: now,
      deadline: now + JOB_DEADLINE_MS,
    };
    PacksSql.insertJob(sql, job);
    // Its segments are stored before its report names them (orphans-ops.ts).
    OrphansOps.noteWriter(sql, now);
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: job.jobId },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: job.deadline },
    );
    return {
      job,
      packs: PacksSql.select(sql),
      build: {
        kind: "index" as const,
        target: tip,
        base: m.indexed,
        segments: [...m.segments],
        prefix: `search/${storageKey(context.entity.repoId)}/${String(now)}-${crypto.randomUUID()}`,
      },
    };
  });
  if (started === undefined) return;
  const { job, packs, build } = started;
  try {
    const accepted = await context.ports.engine.startJob({
      ...(await grantFor(context, "job", null, packs)),
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: job.jobId,
      job: build,
    });
    context.storage.transactionSync(() => {
      PacksSql.dropForgotten(sql, accepted.forgotten);
    });
  } catch (error) {
    const reason =
      "not started: " +
      (error instanceof Error ? error.message : String(error));
    console.warn(
      `search: index of r${String(context.entity.repoId)} ${reason}`,
    );
    context.storage.transactionSync(() => {
      const t = Date.now();
      PacksSql.endJob(sql, job.jobId, "refused", reason);
      refused(sql, reason, t);
      // A reclaim step or a removal's look that found this job running goes now.
      ReclaimOps.afterJob(sql, t);
      RemovalOps.afterJob(sql, t);
    });
  }
}

/**
 * An index job's swap: the manifest replaced if it still indexes the commit the build started from,
 * and the segments it superseded made garbage; else the build's own new segments are. A branch that
 * moved meanwhile wants the next build. In the swap's transaction.
 */
function swapIndex(
  context: Repo.Context,
  job: PacksSql.JobVal,
  value: IndexResult,
  now: number,
): void {
  const { sql } = context;
  const from = job.inputs[0];
  const expected = from === undefined || from === "" ? null : from;
  const before = new Set(SearchSql.select(sql).segments.map((s) => s.key));
  const swapped = SearchSql.swap(sql, expected, value, now);
  const own = `search/${storageKey(context.entity.repoId)}/`;
  const garbage = swapped
    ? value.drop
    : value.segments.map((s) => s.key).filter((k) => !before.has(k));
  for (const k of garbage)
    if (k.startsWith(own))
      PacksSql.insertGarbage(sql, k, "superseded segment", now);
  if (swapped) PacksSql.endJob(sql, job.jobId, "swapped", null);
  else PacksSql.endJob(sql, job.jobId, "refused", "the index moved meanwhile");
  const tip = headTip(sql, context.entity.defaultBranch);
  if (tip !== undefined && tip !== SearchSql.select(sql).indexed)
    markIndex(sql, now);
}

/** An index job refused: the engine was building already ("indexing"), or anything else. */
function refused(sql: SqlStorage, reason: string, now: number): void {
  markIndex(
    sql,
    now + (reason.includes("indexing") ? BUSY_RETRY_MS : RETRY_MS),
  );
}

export {
  afterJob,
  ask,
  BUSY_RETRY_MS,
  index,
  INDEX_DELAY_MS,
  markIndex,
  noteTip,
  refused,
  RETRY_MS,
  SEARCH_ASK_MS,
  swapIndex,
};
