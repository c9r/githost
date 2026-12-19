// The pack jobs' route table entries (lib's route-table shape): RepoDomain's report route, and the
// githost-pack-jobs consumer that calls it. Only repo's own pack-jobs claim is accepted.
import { service, type Consumer, type Route } from "@githost/lib/route-table";

/** The service claim repo's consumer sends a report under: repo's own, for this purpose only. */
const PACK_JOBS = { iss: ["repo"], purpose: "pack-jobs" } as const;

/** An administrator's read of reclaim's state: api's, once auth has said they're a site administrator. */
const RECLAIM_STATE = { iss: ["api"], purpose: "reclaim-state" } as const;

/** An administrator's ask for reclaim's next scan: api's, once auth has said they're a site administrator. */
const RECLAIM_DUE = { iss: ["api"], purpose: "reclaim-due" } as const;

/** An administrator's word to the roots log's update guard: api's, once auth has said they're a site administrator. */
const RECLAIM_GUARD = { iss: ["api"], purpose: "reclaim-guard" } as const;

/** An administrator's connectivity check: api's, once auth has said they're a site administrator. */
const CHECK = { iss: ["api"], purpose: "check" } as const;

/** RepoDomain's `/packs/jobs/:job_id`, `/packs/reclaim` and `/packs/check`. */
const PACKS_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/jobs/:job_id",
    accepts: [service(PACK_JOBS.iss, PACK_JOBS.purpose)],
    subrequests: 0,
    summary:
      "A Container job's report (PackJobReport → {job_id, state}), from repo's githost-pack-jobs consumer: recorded on a running job, with packs/swap enqueued; a repeat or a late report answers the state it finds. 404 a job this repository never started.",
    rows: { read: 10, written: 9 },
  },
  {
    aspect: "packs",
    method: "GET",
    path: "/packs/reclaim",
    accepts: [service(RECLAIM_STATE.iss, RECLAIM_STATE.purpose)],
    subrequests: 0,
    summary:
      "Reclaim's state (Packs.ReclaimState): the first 200 listed packs with what the last scan found in each, the totals, when the next step is due, the job under way, and why reclaim does what it does next or nothing. An administrator's, through api's `reclaim-state` seal.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/reclaim",
    accepts: [service(RECLAIM_DUE.iss, RECLAIM_DUE.purpose)],
    subrequests: 0,
    summary:
      "An administrator's ask for reclaim's next step now, through api's `reclaim-due` seal: it marks reclaim due and changes nothing else, so the next scan looks at every pack, and a rewrite follows when the scan finds one due. 202 with reclaim's state (Packs.ReclaimState) as it then stands.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/guard",
    accepts: [service(RECLAIM_GUARD.iss, RECLAIM_GUARD.purpose)],
    subrequests: 0,
    summary:
      "An administrator's word to the roots log's update guard (Packs.ReclaimGuardAction), through api's `reclaim-guard` seal: {action: release, pack?} lets a held rewrite go (or every one); {action: put-back, pack} lists a kept pack again and stops clean-up here; {action: restart} starts clean-up again. 200 with reclaim's state (Packs.ReclaimState); 409 with why, for a pack that can't be put back or let go, or clean-up that isn't stopped; 400 for another body.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/check",
    accepts: [service(CHECK.iss, CHECK.purpose)],
    subrequests: 0,
    summary:
      "An administrator's connectivity check, through api's `check` seal: recorded as the repository's pack job and its start enqueued (packs/check). 202 {id, running}; 200 {id: null, empty} for a repository that stores nothing; 409 while another pack job runs or the repository is being deleted.",
  },
  {
    aspect: "packs",
    method: "GET",
    path: "/packs/check/:id",
    accepts: [service(CHECK.iss, CHECK.purpose)],
    subrequests: 0,
    summary:
      "A check's state (Packs.CheckState): 202 {id, running} until its report swaps, then 200 with the engine's answer {objects, roots, missing_total, complete, missing, set_apart_total, set_apart, names}, names counting the walked trees' entries a push is now refused for, by kind (dot_git, linked_gitmodules, too_long, other), never a name,, or {id, error}. 404 for an id that isn't a check of this repository.",
  },
];

/** The githost-pack-jobs consumer: one RepoDomain call per report, beside a stored one's get and delete. */
const PACKS_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-pack-jobs",
    maxBatchSize: 10,
    subrequestsPerMessage: 3,
    summary:
      "The engine's pack-job reports: each to its repository's RepoDomain, POST /packs/jobs/:job_id; one too large for a message read back from R2 first and deleted once delivered.",
  },
];

export {
  CHECK,
  PACK_JOBS,
  PACKS_CONSUMERS,
  PACKS_OBJECT_ROUTES,
  RECLAIM_DUE,
  RECLAIM_GUARD,
  RECLAIM_STATE,
};
