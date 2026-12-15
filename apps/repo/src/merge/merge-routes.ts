// The merge aspect's routes, within the repository's object `r<repoId>`, under the pulls segment
// (the Domain sends a path this table knows here, the rest to pulls-routes.ts). Bounds as
// issues-routes.ts: can() once (1), then the gate over the Domain's own rows and one transaction.
//
// PUT /pulls/:number/merge is plat-actors' MergePath (the engine's merge, hooks, the ref update),
// beside GET here: the same path, another method and another table.
import {
  anonymous,
  job,
  principal,
  type Route,
} from "@githost/lib/route-table";

const read = [anonymous, principal, job];
const write = [principal, job];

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
    path: "/pulls/:number(\\d+)/auto-merge",
    accepts: write,
    subrequests: 1,
    summary:
      "Turn on auto-merge (pulls:write; the repository allows it, the pull is open): {method, commitTitle?, commitMessage?}. It merges when the gate passes. 200 with Pulls.AutoMerge.",
  },
  {
    aspect: "merge",
    method: "DELETE",
    path: "/pulls/:number(\\d+)/auto-merge",
    accepts: write,
    subrequests: 1,
    summary:
      "Turn off auto-merge (its enabler, or pulls:write). 204, also when it was off.",
  },
];

export { MERGE_ROUTES };
