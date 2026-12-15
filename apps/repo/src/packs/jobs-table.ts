// The pack jobs' route table entries (lib's route-table shape): RepoDomain's report route, and the
// githost-pack-jobs consumer that calls it. Only repo's own pack-jobs claim is accepted.
import { service, type Consumer, type Route } from "@githost/lib/route-table";

/** The service claim repo's consumer sends a report under: repo's own, for this purpose only. */
const PACK_JOBS = { iss: ["repo"], purpose: "pack-jobs" } as const;

/** RepoDomain's `/packs/jobs/:job_id`. */
const PACKS_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/jobs/:job_id",
    accepts: [service(PACK_JOBS.iss, PACK_JOBS.purpose)],
    subrequests: 0,
    summary:
      "A Container job's report (PackJobReport → {job_id, state}), from repo's githost-pack-jobs consumer: recorded on a running job, with packs/swap enqueued; a repeat or a late report answers the state it finds. 404 a job this repository never started.",
  },
];

/** The githost-pack-jobs consumer: one RepoDomain call per report. */
const PACKS_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-pack-jobs",
    maxBatchSize: 10,
    subrequestsPerMessage: 1,
    summary:
      "The engine's pack-job reports: each to its repository's RepoDomain, POST /packs/jobs/:job_id.",
  },
];

export { PACK_JOBS, PACKS_CONSUMERS, PACKS_OBJECT_ROUTES };
