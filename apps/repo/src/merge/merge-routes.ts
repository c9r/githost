// The merge aspect's routes, within the repository's object `r<repoId>`, under the pulls segment
// (the Domain sends a path this table knows here, the rest to pulls-routes.ts). Bounds as
// issues-routes.ts: can() once (1), then the gate over the Domain's own rows and one transaction.
//
// PUT /pulls/:number/merge is MergePath (merge-path.ts): the engine's merge and the ref update.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

const read = [anonymous, principal, job];
/** The fronts' merge (mcp's merge_pull_request and cancel_merge, the web's merge button) on the caller's seal. */
const merging = [principal, job, service(FRONTS, "collab")];

const MERGE_ROUTES: readonly Route[] = [
  {
    aspect: "merge",
    method: "GET",
    path: "/pulls/:number(\\d+)/merge",
    accepts: read,
    subrequests: 3,
    summary:
      "The merge box for the caller (Merge.MergeBox): the gate (blockers, each with its reason and hint, the mergeable state, the methods), the methods the repository allows, auto-merge if on, and whether the caller may merge or turn on auto-merge. An agent's auto-merge or place in a merge queue, once it's stopped, is put down first (its home asked, ≤2).",
  },
  {
    aspect: "merge",
    method: "PUT",
    path: "/pulls/:number(\\d+)/merge",
    accepts: merging,
    subrequests: 11,
    summary:
      "Merge the pull (MergePath, merge-path.ts): {method?, commitTitle?, commitMessage?, sha?}. 200 Merge.Done; 405 not mergeable (blockers, conflicts), 409 the head or base moved, 403 path grants or the payer's plan, 422/503 the engine (422 too for a fork's head past the object limit). can() 1, a fork head's loan of its packs 1 (forks/lend, once for every call below), the compute ≤3 when stale, the paths' dry run ≤1, the Tenant's reserve 1, the directory's logins 1, the engine's merge 1 (carrying a fork head's objects), and when it finds a githost token the refusal's owner login and leaked-queue send (2: repo/leaked.ts).",
  },
  {
    aspect: "merge",
    method: "PUT",
    path: "/pulls/:number(\\d+)/update-branch",
    accepts: merging,
    subrequests: 27,
    summary:
      "Bring the base's tip into the head branch (UpdateBranch, update-branch.ts): {method?: merge|rebase, expected?}, by the caller and judged as their push of it (contents:write on the head branch, a rebase's as a force push; path grants; linear history; push protection; the push hooks). 200 {oid, method}; 422 a head that isn't `expected`, nothing new on the base, a conflict, a closed pull, a head in another repository; 409 the branch moved meanwhile. can() ≤2, the paths' dry run ≤1, the Tenant's reserve 1, the login ≤1, the engine's merge 1, the hooks ≤3; into a public repository push protection's ≤18.",
  },
  {
    aspect: "merge",
    method: "PUT",
    path: "/pulls/:number(\\d+)/auto-merge",
    accepts: merging,
    subrequests: 1,
    summary:
      "Turn on auto-merge (pulls:write; the repository allows it, the pull is open): {method, commitTitle?, commitMessage?}. It merges when the gate passes. 200 with Pulls.AutoMerge.",
  },
  {
    aspect: "merge",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/auto-merge",
    accepts: merging,
    subrequests: 1,
    summary:
      "Turn off auto-merge (its enabler, or pulls:write). 204, also when it was off.",
  },
];

export { MERGE_ROUTES };
