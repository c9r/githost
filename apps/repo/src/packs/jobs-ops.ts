// The pack jobs' ops (design/repo-packs.md, "A Container job"; the gateway's repo.ts repack, split
// at its await): a job is one message that starts it, a job row, and one message that ends it.
//
// 1. A pack insert marks a repack due when repackPlan says so (noteInsert, in the insert's
//    transaction), and enqueues packs/repack when the mark goes from unset to set.
// 2. packs/repack clears the mark, re-reads the live list, plans, and records the job (running, with
//    its deadline) beside a packs/swap scheduled at the deadline, in one transaction; then asks
//    EngineDomain to start it under a job grant (one subrequest), and returns on its 202. At most
//    one job runs: a second start finds it and returns, and its swap marks the next.
// 3. The engine reports on githost-pack-jobs; repo's consumer hands it to POST /packs/jobs/:job_id,
//    which records it on a running job only (a repeat or a late one changes nothing) and enqueues
//    packs/swap.
// 4. packs/swap holds the queue for one transaction, no await: it re-validates against what landed
//    while the job ran (every merged pack still listed, the repository not deleted), then swaps
//    (inputs to pack_garbage, the output listed, duplicates 0) or refuses (the output to garbage).
//    A job still running past its deadline is refused the same way.
//
// While a job runs the live list is unchanged and the output isn't listed, so reads and pushes see
// the old packs; a push checked against them stays valid after the swap, since a repack drops only
// duplicates.
import type {
  CoverTimes,
  PackJobReport,
  PartedPack,
  RepackResult,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import {
  JOB_DEADLINE_MS,
  type RepackMessage,
  type SwapMessage,
} from "./jobs.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as GuardSql from "./guard-sql.ts";
import * as PacksSql from "./packs-sql.ts";
import * as OrphansOps from "./orphans-ops.ts";
import * as ReclaimOps from "./reclaim-ops.ts";
import * as CoverOps from "./cover-ops.ts";
import * as RemovalOps from "./removal-ops.ts";
import * as SearchOps from "../search/search-ops.ts";
import * as MirrorOps from "../mirror/mirror-ops.ts";
import {
  MAX_STREAM_PACKS,
  REPACK_MAX_BYTES,
  isStray,
  mergedCut,
  objectsOf,
  repackPlan,
} from "./plan.ts";

type JobResult = PackJobReport["result"];

/**
 * The listed packs a repack may merge: those under this repository's own prefix. A fork's borrowed
 * packs stay its owner's (forks.md, "Creation as built"): merging them would copy the parent's
 * objects into the fork's prefix. A pack's key starts `r<id>/`, so a repository without borrowed
 * packs keeps them all.
 */
function ownPacks(
  sql: SqlStorage,
  packs: readonly PacksSql.Val[] = PacksSql.select(sql),
): PacksSql.Val[] {
  const repoId = RepoSql.select(sql)?.repoId;
  if (repoId === undefined) return [...packs];
  const prefix = storageKey(repoId) + "/";
  return packs.filter((p) => p.key.startsWith(prefix));
}

/**
 * The packs a repack may merge: its own, and none hidden (clone-carries.md, step 2), which holds
 * what no clone may be given and must never be merged into a pack one is.
 */
const mergeable = (
  sql: SqlStorage,
  packs?: readonly PacksSql.Val[],
): PacksSql.Val[] => ownPacks(sql, packs).filter((p) => !p.hidden);

/**
 * The packs no repack may merge now: a rewrite under way (reclaim's collect) holds its pick and
 * every pack before it in `packs`, which is all its stored output depends on (ReclaimOps staleOf).
 * Held packs count as frozen in the plan (repackPlan), so they also shrink the others' share.
 */
function held(sql: SqlStorage, packs: readonly PacksSql.Val[]): Set<string> {
  const out = new Set<string>();
  const collect = PacksSql.selectCollect(sql);
  if (collect !== undefined) {
    const at = packs.findIndex((p) => p.key === collect.pick);
    for (const k of collect.older ?? []) out.add(k);
    for (const p of packs.slice(0, at + 1)) out.add(p.key);
  }
  return out;
}

/**
 * The merge due now among `own` (mergeable's), the held packs left out: indexes into `own`.
 *
 * A clone's cover, ready or being built, was built from the packs live when it was asked (its
 * `packs`), and a merge keeps it only if it takes none of them or only them (CoverOps.replaced); one
 * spanning the two drops the cover. So each set of packs alike to every cover (built from by the
 * same covers) is planned on its own, the largest first, the rest frozen; only when none is due is
 * the plan made over all of them, a merge that drops a cover. Holding a cover's packs outright, as
 * this once did, left a busy repository with nothing to merge at all: a rest was asked every minute
 * or two, each of all the packs then live (githost/githost, 2026-12-17: 1,926 packs, one repack in
 * three hours).
 */
function planned(
  sql: SqlStorage,
  own: readonly PacksSql.Val[],
): number[] | null {
  const keep = held(sql, own);
  const plan = (frozen: (p: PacksSql.Val) => boolean): number[] | null =>
    repackPlan(
      own.map((p) =>
        keep.has(p.key) || frozen(p) ? { ...p, bytes: Infinity } : p,
      ),
      MAX_STREAM_PACKS,
      REPACK_MAX_BYTES,
    );
  const builts = CoverOps.bound(sql).map((c) => new Set(c.packs));
  if (builts.length === 0) return plan(() => false);
  const classOf = (p: PacksSql.Val): string =>
    builts.map((b) => (b.has(p.key) ? "1" : "0")).join("");
  const sizes = new Map<string, number>();
  for (const p of own) sizes.set(classOf(p), (sizes.get(classOf(p)) ?? 0) + 1);
  for (const [alike] of [...sizes].sort((a, b) => b[1] - a[1])) {
    const within = plan((p) => classOf(p) !== alike);
    if (within !== null) return within;
  }
  return plan(() => false);
}

/**
 * After a pack is listed, in the same transaction: mark a repack due when one is, and enqueue
 * packs/repack only when the mark goes from unset to set.
 */
function noteInsert(sql: SqlStorage, now: number): void {
  // A frozen pack that may overlap older ones, never scanned: a merge never takes it in, so the
  // scan's exact count settles it, now rather than on reclaim's cadence. Any other such pack: the
  // scan measures the overlap on its cadence (reclaimPick's rule 3), which no deletion may ever mark.
  if (PacksSql.selectUnsettled(sql, REPACK_MAX_BYTES / 2))
    ReclaimOps.markReclaim(sql, now);
  else if (PacksSql.selectUnsettled(sql, 0)) ReclaimOps.noteReclaim(sql, now);
  // A borrowed pack's is its owner's to drop.
  if (ownPacks(sql).some((p) => p.stray !== undefined))
    ReclaimOps.noteStray(sql, now);
  noteRepack(sql, now);
}

/**
 * The hidden packs a repack may merge among themselves: its own, hidden, and unmarked. Only rewrites
 * list hidden packs (what only kept roots reach: a deleted or moved ref's history, kept for undoing,
 * a removed commit's), one or two a rewrite, and nothing else ever took them out of the list: a busy
 * repository that deletes refs all day held hundreds, every one listed in every plan, grant and swap
 * (githost/githost, 2026-12-17: 513 hidden of 520 listed). Merged only with each other, so nothing
 * hidden goes into a pack a clone is given, and the output is hidden as they were. A marked one (a
 * ref may reach into it: a fetch's grant lists it, packsFor) waits for the scan that clears it, so
 * a merge never widens what a grant lists.
 */
/** The most hidden packs one merge takes. */
const MAX_HIDDEN_MERGE = 64;

const hiddenMergeable = (
  sql: SqlStorage,
  packs?: readonly PacksSql.Val[],
): PacksSql.Val[] =>
  ownPacks(sql, packs).filter((p) => p.hidden && !isStray(p));

/**
 * `merge` (a plan's keys) on one side of the reachable set in force only (PacksSql.selectMergeSides).
 * A merge of a pack only the set may vouch for with one listed since it is one only the set vouches
 * for (swapRepack), so what it took from the newer pack would be refused to a read by id until the
 * next scan ended: a wiki save that read its base by blob id just after such a merge was answered
 * 404, and the save 409 (the rows round, 2026-12-18). So a plan holding both merges one side and
 * leaves the other listed as it is: the newer when it's as many packs, else the older, the packs on
 * neither going with either. A side of one pack that overlaps nothing isn't worth a merge
 * (repackPlan's rule); with neither worth one, nothing merges until the next scan, due now, puts
 * the newer packs before the set. Only a scan's swap moves the set, and no merge runs beside one
 * (one job at a time), so the sides planned are the sides at the swap.
 */
function unmixed(
  sql: SqlStorage,
  packs: readonly PacksSql.Val[],
  merge: string[],
  now: number,
): string[] | undefined {
  const sides = PacksSql.selectMergeSides(sql, merge);
  if (sides.judged.length === 0 || sides.fresh.length === 0) return merge;
  const judged = new Set(sides.judged);
  const fresh = new Set(sides.fresh);
  const newer = merge.filter((k) => !judged.has(k));
  const older = merge.filter((k) => !fresh.has(k));
  const overlaps = new Set(
    packs.filter((p) => p.duplicates > 0).map((p) => p.key),
  );
  const worth = (side: readonly string[]): boolean =>
    side.length > 1 || side.some((k) => overlaps.has(k));
  for (const side of newer.length >= older.length
    ? [newer, older]
    : [older, newer])
    if (worth(side)) return side;
  ReclaimOps.markReclaim(sql, now);
  return undefined;
}

/**
 * The merge due now, or undefined: of the packs a clone is given (planned), and when none is due,
 * of the unmarked hidden ones among themselves, the held packs frozen as ever; either on one side
 * of the reachable set in force (unmixed).
 */
function nextMerge(
  sql: SqlStorage,
  packs: readonly PacksSql.Val[],
  now: number,
): { readonly merge: string[]; readonly hidden: boolean } | undefined {
  const keys = (own: readonly PacksSql.Val[], plan: readonly number[]) =>
    plan.flatMap((i) => {
      const p = own[i];
      return p === undefined ? [] : [p.key];
    });
  const own = mergeable(sql, packs);
  const plan = planned(sql, own);
  if (plan !== null) {
    const merge = unmixed(sql, packs, keys(own, plan), now);
    return merge === undefined ? undefined : { merge, hidden: false };
  }
  const hidden = hiddenMergeable(sql, packs);
  const keep = held(sql, packs);
  const hiddenPlan = repackPlan(
    hidden.map((p) => (keep.has(p.key) ? { ...p, bytes: Infinity } : p)),
    MAX_STREAM_PACKS,
    REPACK_MAX_BYTES,
  );
  // The oldest first, at most MAX_HIDDEN_MERGE a job: hundreds wait on a busy repository, and each
  // merged is an index the engine opens. The output lists after them, so the next round takes the
  // next oldest rather than merging it again.
  if (hiddenPlan === null) return undefined;
  const merge = unmixed(
    sql,
    packs,
    keys(hidden, hiddenPlan.slice(0, MAX_HIDDEN_MERGE)),
    now,
  );
  return merge === undefined ? undefined : { merge, hidden: true };
}

/**
 * Mark a repack due when one is, and enqueue packs/repack only when the mark goes from unset to
 * set: after an insert, and after a reclaim or index job ends, since packs/repack clears the mark
 * and returns while such a job runs.
 */
function noteRepack(sql: SqlStorage, now: number): void {
  if (nextMerge(sql, PacksSql.select(sql), now) === undefined) return;
  if (PacksSql.markWork(sql, "repack", now))
    QueueSql.enqueue<RepackMessage>(
      sql,
      { type: "packs/repack" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * packs/repack: start the planned merge as a Container job. The mark clears first, so a drop leaves
 * the next insert, or the end of the job that stopped it, free to set it again. A start that fails
 * ends its job and throws: the message's retry plans again.
 *
 * Beside a rewrite under way (its collect record, kept from its first start until its swap or its
 * drop, across every start again), its pick and the packs older than it stay out of the merge: a
 * merge of any of them makes what it stored stale (staleOf), and a repository that merged them
 * between its starts would never finish one. The newer packs merge as ever (held), as do packs beside a clone's cover.
 */
async function repack(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const now = Date.now();
  const started = context.storage.transactionSync(() => {
    PacksSql.clearWork(sql, "repack");
    if (context.entity.state !== "live" || PacksSql.selectJobRunning(sql))
      return undefined;
    const packs = PacksSql.select(sql);
    // Held packs count as frozen (held). Holding every repack for the rewrite instead let a busy
    // repository's pushes pile up while a rewrite of a large pack kept missing its deadline, and
    // every clone then went to the engine (githost/program, 2026-12-16: 61 packs).
    const next = nextMerge(sql, packs, now);
    // Nothing to merge: a reclaim step that let this go first (ReclaimOps.reclaim) goes now.
    if (next === undefined) {
      ReclaimOps.afterJob(sql, now);
      return undefined;
    }
    const { merge, hidden } = next;
    const key = `${storageKey(context.entity.repoId)}/${String(now)}-${crypto.randomUUID()}.pack`;
    const job: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: "repack",
      inputs: merge,
      outputKey: key,
      startedAt: now,
      deadline: now + JOB_DEADLINE_MS,
    };
    PacksSql.insertJob(sql, job);
    OrphansOps.noteWriter(sql, now);
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: job.jobId },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: job.deadline },
    );
    return { job, packs, merge, key, hidden };
  });
  if (started === undefined) return;
  const { job, packs, merge, key, hidden } = started;
  try {
    const accepted = await context.ports.engine.startJob({
      // A merge leaves out what a pack it's given holds. A merge of the packs a clone is given is
      // given no hidden one, so it leaves out nothing only a hidden pack holds. A merge of hidden
      // packs is given every pack: what it leaves out stays in a pack listed still, visible or not.
      ...(await grantFor(
        context,
        "job",
        null,
        hidden ? packs : packs.filter((p) => !p.hidden),
      )),
      // The repository's objects and bytes, which size its engine (engine-size.ts).
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: job.jobId,
      job: { kind: "repack", merge, key },
    });
    context.storage.transactionSync(() => {
      PacksSql.dropForgotten(sql, accepted.forgotten);
    });
  } catch (error) {
    context.storage.transactionSync(() => {
      refuse(
        context,
        job.jobId,
        "not started: " + messageOf(error),
        Date.now(),
      );
      ReclaimOps.afterJob(sql, Date.now());
      SearchOps.afterJob(sql, Date.now());
      RemovalOps.afterJob(sql, Date.now());
    });
    throw error;
  }
}

/**
 * A report, as POST /packs/jobs/:job_id has it: recorded on a running job, with its swap enqueued.
 * The job's state after, or undefined for a job this repository never started.
 */
function recordReport(
  context: Repo.Context,
  jobId: string,
  report: PackJobReport,
): PacksSql.JobState | undefined {
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const job = PacksSql.selectJob(sql, jobId);
    // A clone's cover runs beside the pack jobs, with a table of its own.
    if (job === undefined) return CoverOps.recordReport(sql, jobId, report);
    if (job.kind !== report.kind)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: `job ${jobId} is a ${job.kind}, not a ${report.kind}`,
      });
    const result = heldToRoots(job, report);
    if (!PacksSql.reportJob(sql, jobId, JSON.stringify(result)))
      return job.state;
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId },
      // Any job's: reclaim waits for the one running, whatever it is.
      { priority: ReclaimOps.stepPriority(sql) },
    );
    return "reported";
  });
}

/**
 * A scan's, rewrite's or check's result, held to the roots it was sent: unless the report says the
 * engine was given exactly those (the object, the count and the digest), it's taken as a failure, so
 * nothing is swapped in from it. An engine from before it says nothing, and an EngineDomain that
 * read the object and not its delta can't say the same: either way the job is refused and tried
 * again, rather than drop what the delta adds (a push between the stored list and the job).
 */
function heldToRoots(
  job: PacksSql.JobVal,
  report: PackJobReport,
): PackJobReport["result"] {
  const { result } = report;
  if (
    !result.ok ||
    (job.kind !== "scan" && job.kind !== "rewrite" && job.kind !== "check")
  )
    return result;
  const sent = job.rootsSent;
  const read = report.roots;
  if (sent === null)
    return { ok: false, error: "its roots weren't recorded as sent" };
  if (read === undefined)
    return {
      ok: false,
      error: "the engine didn't say which roots it was given",
    };
  if (
    read.key !== sent.key ||
    read.count !== sent.count ||
    read.digest !== sent.digest
  )
    return {
      ok: false,
      error: `the engine was given other roots (${read.key}, ${String(read.count)}) than it was sent (${sent.key}, ${String(sent.count)})`,
    };
  return result;
}

/**
 * What a rewrite about to be swapped in was given wrong (ReclaimOps.wrongRoots), undefined when it
 * wasn't checked: another job, or one that will be refused whatever the list says. A rewrite that
 * wasn't checked is never swapped in (ReclaimOps.swapRewrite).
 */
async function wrongFor(
  context: Repo.Context,
  jobId: string,
): Promise<readonly string[] | undefined> {
  const { sql } = context;
  const job = PacksSql.selectJob(sql, jobId);
  if (job?.kind !== "rewrite" || job.state !== "reported") return undefined;
  if (context.entity.state !== "live") return undefined;
  if (ReclaimOps.rootsChanged(sql, context.entity.repoId)) return undefined;
  return ReclaimOps.wrongRoots(context);
}

/**
 * packs/swap: one transaction, after a rewrite's roots are checked, a page at a time. A job ended
 * already, or running before its deadline, is left as it is; else it swaps or is refused. Never
 * throws: every failure is a refusal, recorded.
 */
async function swap(
  context: Repo.Context,
  message: SwapMessage,
): Promise<void> {
  const { sql } = context;
  const wrong = await wrongFor(context, message.jobId);
  context.storage.transactionSync(() => {
    const now = Date.now();
    const job = PacksSql.selectJob(sql, message.jobId);
    if (job === undefined) return;
    if (job.state === "running") {
      if (now >= job.deadline) {
        refuse(context, job.jobId, "no report by its deadline", now);
        logSwap(context, job, now);
        RemovalOps.swapped(context, job.jobId, now);
        ReclaimOps.afterJob(sql, now);
        SearchOps.afterJob(sql, now);
        RemovalOps.afterJob(sql, now);
        MirrorOps.afterJob(sql, now);
        if (job.kind !== "repack") noteRepack(sql, now);
      }
      return;
    }
    if (job.state !== "reported") return;
    let result: JobResult;
    try {
      result = parseResult(JSON.parse(job.result ?? "null"));
    } catch (error) {
      refuse(context, job.jobId, "report: " + messageOf(error), now);
      RemovalOps.swapped(context, job.jobId, now);
      return;
    }
    if (!result.ok) refuse(context, job.jobId, "engine: " + result.error, now);
    else if (context.entity.state !== "live") {
      if (result.kind === "rewrite")
        for (const x of result.value.extras)
          PacksSql.insertGarbage(sql, x.key, "job refused", now);
      refuse(context, job.jobId, "the repository is being deleted", now);
    } else if (result.kind === "cover") {
      // A cover is never one of pack_jobs' (cover-ops.ts keeps its own): what it stored goes.
      PacksSql.insertGarbage(sql, result.value.key, "not a pack job's", now);
      refuse(context, job.jobId, "a cover's report for a pack job", now);
    } else if (result.kind === "check" || result.kind === "reaches")
      // Read-only: its answer stays on the row (pack_jobs.result) for whoever asked.
      PacksSql.endJob(sql, job.jobId, "swapped", null);
    else if (result.kind === "index")
      SearchOps.swapIndex(context, job, result.value, now);
    else if (result.kind === "mirror")
      MirrorOps.swapMirror(sql, job, result.value, now);
    else if (result.kind === "scan")
      ReclaimOps.swapScan(sql, context.entity.repoId, job, result.value, now);
    else if (result.kind === "rewrite") {
      if (
        ReclaimOps.swapRewrite(
          sql,
          context.entity.repoId,
          job,
          result.value,
          wrong,
          now,
        )
      ) {
        // The rewrite's packs hold part of what its pick did: a cover built from it stands.
        CoverOps.replaced(
          sql,
          job.inputs,
          [
            ...(result.value.objects > 0 ? [result.value.key] : []),
            ...result.value.extras.map((x) => x.key),
            ...(result.value.kept === undefined || result.value.kept === null
              ? []
              : [result.value.kept.key]),
          ],
          now,
          "rewrite",
        );
        noteInsert(sql, now);
      }
    } else swapRepack(context, job, result.value, now);
    logSwap(context, job, now);
    // A reclaim step or an index build that found this job running goes now, and a repack that
    // did (a repack's own swap marks the next, and its refusal waits for an insert). A removal's
    // look leaves `looking` first, so another can be asked.
    RemovalOps.swapped(context, job.jobId, now);
    ReclaimOps.afterJob(sql, now);
    SearchOps.afterJob(sql, now);
    RemovalOps.afterJob(sql, now);
    MirrorOps.afterJob(sql, now);
    if (job.kind !== "repack") noteRepack(sql, now);
  });
  await ReclaimOps.foldLong(context);
}

/**
 * One line for each job's swap, whatever ended it: its outcome, how long since it started, and the
 * list it leaves, so an operator can follow a repository's storage from the log alone. A rewrite
 * collected again, a repack refused and a merge that lands all read alike here, and nothing else
 * said them (githost/githost, 2026-12-17: the pack count crept, and no line said which jobs swapped).
 */
function logSwap(
  context: Repo.Context,
  job: PacksSql.JobVal,
  now: number,
): void {
  const { sql } = context;
  const ended = PacksSql.selectJob(sql, job.jobId);
  if (ended === undefined) return;
  const packs = PacksSql.select(sql);
  const hidden = packs.filter((p) => p.hidden).length;
  const marked = packs.filter((p) => !p.hidden && isStray(p)).length;
  const kept = held(sql, packs).size;
  const outcome =
    ended.state === "refused"
      ? `refused: ${ended.lastError ?? "no reason recorded"}`
      : ended.state;
  console.info(
    `packs: r${String(context.entity.repoId)} swap ${job.kind} ${job.jobId} ${outcome}, ${String(Math.round((now - job.startedAt) / 1000))} s after its start; ${String(packs.length)} listed (${String(hidden)} hidden, ${String(marked)} marked, ${String(kept)} held by a rewrite)`,
  );
}

/** A repack's swap: every merged pack still listed, and the output the key it was given. */
function swapRepack(
  context: Repo.Context,
  job: PacksSql.JobVal,
  value: RepackResult,
  now: number,
): void {
  const { sql } = context;
  const live = PacksSql.select(sql);
  const listed = new Set(live.map((p) => p.key));
  const gone = job.inputs.filter((k) => !listed.has(k));
  if (gone.length > 0) {
    refuse(context, job.jobId, "no longer listed: " + gone.join(", "), now);
    return;
  }
  if (value.key !== job.outputKey) {
    refuse(context, job.jobId, "the engine stored " + value.key, now);
    return;
  }
  const inputs = new Set(job.inputs);
  // Hidden packs merge only among themselves (hiddenMergeable), and a pack's hidden flag changes
  // only with its key (a rewrite's replaceInPlace), so its inputs are all hidden or none is.
  const hiddenIn = live.filter((p) => inputs.has(p.key) && p.hidden).length;
  if (hiddenIn !== 0 && hiddenIn !== inputs.size) {
    refuse(context, job.jobId, "its packs are hidden and visible both", now);
    return;
  }
  const hidden = hiddenIn > 0;
  // A hidden pack is never streamed, so the output of hidden ones has no cut to keep.
  const cut = hidden
    ? null
    : mergedCut(
        live,
        inputs,
        new Set(PacksSql.selectLive(sql).map((p) => p.key)),
      );
  // A merge drops no object, so it holds every stray tip its inputs did.
  const stray = live.flatMap((p) => (inputs.has(p.key) ? (p.stray ?? []) : []));
  // Nor anything the reachable set in force judged unreachable: listed now, the output would vouch
  // for it to a read by id. So it's one the set alone vouches for. It never also takes a pack listed
  // since the set (unmixed), whose objects a read by id would be refused until the next scan.
  const judged = PacksSql.selectMergeJudged(sql, job.inputs);
  if (judged.judged && judged.fresh) {
    refuse(
      context,
      job.jobId,
      "its packs are both judged by the reachable set and listed since it",
      now,
    );
    return;
  }
  // The update's guard passes on to what holds the packs it guards, and keeps them a week.
  if (value.objects > 0) GuardSql.passOn(sql, job.inputs, value, hidden);
  for (const k of job.inputs) {
    PacksSql.deletePack(sql, k);
    ReclaimOps.retire(sql, k, PacksSql.REPACKED, now);
  }
  // What only the dropped packs held (a rewrite's leftovers) is no longer served: nor cached.
  if (job.inputs.length > 0) PacksSql.bumpCacheEpoch(sql);
  if (job.inputs.length > 0) ReclaimOps.noteMerged(sql);
  // Objects kept packs hold were left out, so it overlaps none of them; `merged` names what it
  // holds, so a push the engine checked against the packs it replaced isn't counted as overlapping
  // it (Overlap).
  if (value.objects > 0)
    PacksSql.insert(
      sql,
      {
        key: value.key,
        objects: value.objects,
        bytes: value.bytes,
        agent: "githost",
        cut,
        merged: job.inputs,
        stray,
        judged: judged.judged,
        ...(hidden ? { hidden: true } : {}),
      },
      {
        kind: "counted",
        duplicates: 0,
        against: PacksSql.select(sql).map((p) => p.key),
      },
      now,
    );
  else PacksSql.insertGarbage(sql, value.key, "repack stored nothing", now);
  // A cover built from every merged pack is built from the output now: it holds what they did.
  CoverOps.replaced(
    sql,
    job.inputs,
    value.objects > 0 ? [value.key] : [],
    now,
    "merge",
  );
  PacksSql.endJob(sql, job.jobId, "swapped", null);
  noteInsert(sql, now);
}

/**
 * End a job refused: its output, if it named one, is garbage (deleting a key never stored is
 * harmless). A repack's refusal doesn't mark the next repack: the next pack insert does, so an
 * engine that keeps failing isn't asked again at once.
 */
function refuse(
  context: Repo.Context,
  jobId: string,
  reason: string,
  now: number,
): void {
  const job = PacksSql.selectJob(context.sql, jobId);
  if (job === undefined) return;
  console.warn(
    `packs: job ${jobId} (${job.kind}) of r${String(context.entity.repoId)} refused: ${reason}`,
  );
  PacksSql.endJob(context.sql, jobId, "refused", reason);
  // A rewrite's key stays while reclaim will collect it again (reclaim-collect): the engine keeps
  // the job by key, and the next start of it collects what's stored.
  if (
    job.outputKey !== null &&
    PacksSql.selectCollect(context.sql)?.key !== job.outputKey
  )
    PacksSql.insertGarbage(context.sql, job.outputKey, "job refused", now);
  if (job.kind === "index") SearchOps.refused(context.sql, reason, now);
  else if (job.kind === "scan" || job.kind === "rewrite")
    ReclaimOps.refused(context.sql, now);
  else if (job.kind === "mirror")
    MirrorOps.refused(context.sql, job, reason, now);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const count = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A report's result, checked as far as a swap reads it; a 400 when it isn't one. */
function parseResult(v: unknown): JobResult {
  const bad = (message: string): never => {
    throw new HttpError({ status: 400, type: "contract", message });
  };
  if (!isRecord(v)) return bad("result must be an object");
  if (v.ok === false)
    return typeof v.error === "string"
      ? { ok: false, error: v.error }
      : bad("a failed result names its error");
  if (v.ok !== true) return bad("result.ok must be a boolean");
  const value = v.value;
  if (!isRecord(value)) return bad("result.value must be an object");
  switch (v.kind) {
    case "mirror":
      return { ok: true, kind: "mirror", value: MirrorOps.resultOf(value) };
    case "repack":
    case "rewrite":
      if (
        typeof value.key !== "string" ||
        !count(value.objects) ||
        !count(value.bytes)
      )
        return bad("a stored pack names its key, objects and bytes");
      return v.kind === "repack"
        ? {
            ok: true,
            kind: "repack",
            value: {
              key: value.key,
              objects: value.objects,
              bytes: value.bytes,
            },
          }
        : {
            ok: true,
            kind: "rewrite",
            value: {
              key: value.key,
              objects: value.objects,
              bytes: value.bytes,
              deduplicated: count(value.deduplicated) ? value.deduplicated : 0,
              extras: Array.isArray(value.extras)
                ? value.extras.map((x: unknown) =>
                    isRecord(x) &&
                    typeof x.key === "string" &&
                    count(x.objects) &&
                    count(x.bytes) &&
                    (x.hidden === undefined || typeof x.hidden === "boolean")
                      ? {
                          key: x.key,
                          objects: x.objects,
                          bytes: x.bytes,
                          ...(x.hidden === true ? { hidden: true } : {}),
                        }
                      : bad(
                          "a rewrite's extras name their key, objects and bytes",
                        ),
                  )
                : bad("a rewrite's report lists its extras"),
              // Absent from an engine before the split (clone-carries.md, step 2).
              ...(value.kept === undefined
                ? {}
                : value.kept === null
                  ? { kept: null }
                  : isRecord(value.kept) &&
                      typeof value.kept.key === "string" &&
                      count(value.kept.objects) &&
                      count(value.kept.bytes)
                    ? {
                        kept: {
                          key: value.kept.key,
                          objects: value.kept.objects,
                          bytes: value.kept.bytes,
                        },
                      }
                    : bad(
                        "a rewrite's kept pack names its key, objects and bytes",
                      )),
            },
          };
    case "scan":
      if (!Array.isArray(value.packs))
        return bad("a scan's report lists its packs");
      return {
        ok: true,
        kind: "scan",
        value: {
          packs: value.packs.map((p: unknown) =>
            isRecord(p) &&
            typeof p.key === "string" &&
            count(p.bytes) &&
            count(p.live) &&
            count(p.unreachable) &&
            count(p.duplicates)
              ? {
                  key: p.key,
                  bytes: p.bytes,
                  live: p.live,
                  unreachable: p.unreachable,
                  duplicates: p.duplicates,
                  ...(count(p.hidden) ? { hidden: p.hidden } : {}),
                }
              : bad(
                  "a scanned pack names its key, bytes, live, unreachable and duplicates",
                ),
          ),
          reachable: count(value.reachable) ? value.reachable : 0,
          missing: count(value.missing) ? value.missing : 0,
          ...(value.split === true ? { split: true } : {}),
          ...(typeof value.reach === "string" ? { reach: value.reach } : {}),
        },
      };
    case "index":
      if (
        typeof value.indexed !== "string" ||
        !Array.isArray(value.segments) ||
        !Array.isArray(value.drop)
      )
        return bad("an index names its commit, segments and dropped keys");
      return {
        ok: true,
        kind: "index",
        value: {
          indexed: value.indexed,
          segments: value.segments.map((x: unknown) =>
            isRecord(x) &&
            typeof x.key === "string" &&
            count(x.docs) &&
            count(x.bytes)
              ? { key: x.key, docs: x.docs, bytes: x.bytes }
              : bad("an index's segments name their key, docs and bytes"),
          ),
          drop: value.drop.map((k: unknown) =>
            typeof k === "string" ? k : bad("an index drops keys"),
          ),
          stats: isRecord(value.stats) ? value.stats : {},
        },
      };
    case "check": {
      const missing = value.missing;
      // An object a check names: its id, and the root it hangs from (`is_root`: the root itself).
      const namedObject = (
        m: unknown,
      ): { id: string; root: string; is_root: boolean } =>
        isRecord(m) &&
        typeof m.id === "string" &&
        typeof m.root === "string" &&
        typeof m.is_root === "boolean"
          ? { id: m.id, root: m.root, is_root: m.is_root }
          : bad("a checked object names its id, root and is_root");
      if (
        !count(value.objects) ||
        !count(value.roots) ||
        !count(value.missing_total) ||
        typeof value.complete !== "boolean" ||
        !Array.isArray(missing)
      )
        return bad(
          "a check names its objects, roots, missing_total, complete and missing",
        );
      return {
        ok: true,
        kind: "check",
        value: {
          objects: value.objects,
          roots: value.roots,
          missing_total: value.missing_total,
          complete: value.complete,
          missing: missing.map(namedObject),
          // An engine from before the split's check says nothing of these.
          set_apart_total: count(value.set_apart_total)
            ? value.set_apart_total
            : 0,
          set_apart: Array.isArray(value.set_apart)
            ? value.set_apart.map(namedObject)
            : [],
          // Counts alone, by kind; an engine from before the count says nothing.
          ...(isRecord(value.names)
            ? {
                names: {
                  dot_git: count(value.names.dot_git)
                    ? value.names.dot_git
                    : bad("a check's names are counts"),
                  linked_gitmodules: count(value.names.linked_gitmodules)
                    ? value.names.linked_gitmodules
                    : bad("a check's names are counts"),
                  too_long: count(value.names.too_long)
                    ? value.names.too_long
                    : bad("a check's names are counts"),
                  other: count(value.names.other)
                    ? value.names.other
                    : bad("a check's names are counts"),
                },
              }
            : {}),
        },
      };
    }
    case "reaches": {
      const ids = (x: unknown, what: string): string[] =>
        Array.isArray(x)
          ? x.map((id: unknown) => (typeof id === "string" ? id : bad(what)))
          : bad(what);
      if (typeof value.commit !== "string" || typeof value.stored !== "boolean")
        return bad("what holds a commit names it, and whether it's stored");
      const { commit, stored, kind, names } = value;
      if (kind === "tag" || kind === "tree" || kind === "blob")
        return {
          ok: true,
          kind: "reaches",
          value: {
            commit,
            kind,
            stored,
            names: typeof names === "string" ? names : null,
          },
        };
      if (
        (kind !== "commit" && kind !== null) ||
        !count(value.files_unread) ||
        !count(value.copies_unread) ||
        !count(value.roots) ||
        !count(value.holding_total) ||
        !count(value.broken_total) ||
        !count(value.files_total) ||
        !count(value.files_checked) ||
        !count(value.copies_total) ||
        !Array.isArray(value.copies)
      )
        return bad(
          "what holds a commit says what it is, its totals and copies",
        );
      return {
        ok: true,
        kind: "reaches",
        value: {
          commit,
          kind,
          stored,
          roots: value.roots,
          holding: ids(value.holding, "holding lists object ids"),
          holding_total: value.holding_total,
          broken: ids(value.broken, "broken lists object ids"),
          broken_total: value.broken_total,
          files_total: value.files_total,
          files_checked: value.files_checked,
          files_unread: value.files_unread,
          copies_unread: value.copies_unread,
          copies_total: value.copies_total,
          copies: value.copies.map((c: unknown) =>
            isRecord(c) &&
            typeof c.id === "string" &&
            typeof c.path === "string" &&
            typeof c.root === "string"
              ? { id: c.id, path: c.path, root: c.root }
              : bad("a copy names its id, path and root"),
          ),
        },
      };
    }
    case "cover":
      if (
        typeof value.key !== "string" ||
        !count(value.objects) ||
        !count(value.bytes)
      )
        return bad("a cover names its key, and counts its objects and bytes");
      {
        // Built as a flight, its parts: kept, or the cover would be served as one pack at its
        // prefix, which holds none (cover-ops.ts partedOf checks them against key and length).
        const parted = partedReport(value.parted);
        const ms = msReport(value.ms);
        if (parted === "bad" || ms === "bad")
          return bad(
            "a cover's parts are {prefix, parts, total}, its ms counts",
          );
        return {
          ok: true,
          kind: "cover",
          value: {
            key: value.key,
            objects: value.objects,
            bytes: value.bytes,
            ...(parted === undefined ? {} : { parted }),
            ...(ms === undefined ? {} : { ms }),
          },
        };
      }
    default:
      return bad(
        "result.kind must be mirror, repack, scan, rewrite, index, check, reaches or cover",
      );
  }
}

/** A cover report's `parted`: absent, its shape, or "bad". */
function partedReport(v: unknown): PartedPack | undefined | "bad" {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null) return "bad";
  const prefix: unknown = Reflect.get(v, "prefix");
  const parts: unknown = Reflect.get(v, "parts");
  const total: unknown = Reflect.get(v, "total");
  return typeof prefix === "string" && count(parts) && count(total)
    ? { prefix, parts, total }
    : "bad";
}

/** A cover report's `ms`, the engine's account of its time: absent, its counts, or "bad". */
function msReport(v: unknown): CoverTimes | undefined | "bad" {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null) return "bad";
  const fill: unknown = Reflect.get(v, "fill");
  const wait: unknown = Reflect.get(v, "wait");
  const build: unknown = Reflect.get(v, "build");
  return count(fill) && count(wait) && count(build)
    ? { fill, wait, build }
    : "bad";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { noteInsert, parseResult, recordReport, repack, swap };
