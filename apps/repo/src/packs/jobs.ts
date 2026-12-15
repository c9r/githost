// The pack aspect's Container jobs (program projects/platform/notebooks/design/repo-packs.md, "A
// Container job"): what the Repo DO starts on EngineDomain (a repack, reclaim's scan and rewrite,
// and code search's index build), and how the engine's report comes back. The engine binds nothing of repo's: it
// sends the report (engine.ts's PackJobReport) on the Workers Queue githost-pack-jobs, which repo
// consumes (jobs-queue.ts) and hands to the repository's RepoDomain, POST /packs/jobs/:job_id
// (jobs-routes.ts), under repo's own service claim.

/** The service claim repo's consumer sends a report under: repo's own, for this purpose only. */
const PACK_JOBS = { iss: ["repo"], purpose: "pack-jobs" } as const;

/**
 * A job not reported by then is refused at its swap (packs/swap, scheduled at it), and its output,
 * if one comes later, is garbage: the engine reports a lost job never, and a late one finds it ended.
 */
const JOB_DEADLINE_MS = 30 * 60_000;

/**
 * packs/repack: a merge is due (repackPlan). May be dropped: the next pack insert sets the mark
 * again, and nothing is lost meanwhile but streaming efficiency.
 */
interface PacksRepackMessage {
  readonly type: "packs/repack";
}

/**
 * packs/reclaim: reclaim's next step is due (reclaim-ops.ts): a rewrite or a scan. Must not be lost:
 * it's how a pushed-away object leaves storage. Its state is pack_work's `reclaim` mark, so a repeat
 * finds nothing due and does nothing.
 */
interface PacksReclaimMessage {
  readonly type: "packs/reclaim";
}

/**
 * packs/index: a code index build is due (search-ops.ts). May be dropped: pack_work's `index` mark
 * stays set, so the next pack job's end, push to HEAD's branch or query sends it again, and only the
 * index's freshness waits.
 */
interface PacksIndexMessage {
  readonly type: "packs/index";
}

/**
 * packs/swap: a job's report recorded (enqueued with it), or its deadline (scheduled at start).
 * Must not be lost: it ends the job, and only it puts the output in or makes it garbage.
 */
interface PacksSwapMessage {
  readonly type: "packs/swap";
  readonly jobId: string;
}

export type {
  PacksIndexMessage as IndexMessage,
  PacksReclaimMessage as ReclaimMessage,
  PacksRepackMessage as RepackMessage,
  PacksSwapMessage as SwapMessage,
};
export { JOB_DEADLINE_MS, PACK_JOBS };
