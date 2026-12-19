// The merge queue's routes, within the repository's object `r<repoId>`: a pull's entry under the
// pulls segment (the Domain sends a path this table knows here), and a base's queue under its own.
// Bounds as issues-routes.ts: can() once or twice (at most 2), then one transaction; the steps
// that call out (building and landing a group) are the actor's, never a route's.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** Agents' homes one queue's page asks (a call each), however many agents its entries are by. */
const MAX_PAGE_ASKS = 8;

const read = [anonymous, principal, job];
/** Entering and leaving the queue: the fronts' too (mcp's merge_pull_request and cancel_merge). */
const write = [principal, job, service(FRONTS, "collab")];

const MERGE_QUEUE_ROUTES: readonly Route[] = [
  {
    aspect: "merge-queue",
    method: "PUT",
    path: "/pulls/:number(\\d+)/queue",
    accepts: write,
    subrequests: 6,
    summary:
      "Add the pull to its base's merge queue (pulls:merge on the base): {expectedHead?, jump?}. A jump goes to the front, only for someone who may bypass the rule. 403 when a path-limited caller's grants don't cover the pull's changes (forks/lend 1 for a fork's head, the engine's dry run 1). 503 when whether the pull's reviewers may still write can't be read (their Tenant, ≤1). 422 when the base has no queue, its grouping isn't ALLGREEN, the pull isn't ready (its own required checks included), or the queue is full. 200 with MergeQueue.EntryVal; already queued answers its entry, unless an agent stopped since entered it, whose entry goes first (its home asked, ≤2).",
  },
  {
    aspect: "merge-queue",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/queue",
    accepts: write,
    subrequests: 2,
    summary:
      "Take the pull out of the queue (MANUAL): its enqueuer or author with pulls:write, anyone else with pulls:merge on the base. Every group behind it is rebuilt. 204, also when it wasn't queued.",
  },
  {
    aspect: "merge-queue",
    method: "GET",
    path: "/merge-queue",
    accepts: read,
    subrequests: 1 + MAX_PAGE_ASKS,
    summary:
      "A base's merge queue (?branch=): the rule's configuration with its required checks, and its entries in order with their groups (MergeQueue.QueueVal). The entries of agents stopped since they entered them go first (≤8 agents' homes asked).",
  },
];

export { MAX_PAGE_ASKS, MERGE_QUEUE_ROUTES };
