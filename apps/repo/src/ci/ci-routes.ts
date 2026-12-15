// The ci aspect's routes within the repository's object `r<repoId>`: checks and statuses, the first
// slice of design/repo.md's ci table (runs, workflows, artifacts and caches join with their tables).
// Each: can() once (1), then the aspect's own rows in one transaction.
import {
  anonymous,
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const read = [anonymous, principal, job, COLLAB];
const write = [principal, COLLAB];

const CI_ROUTES: readonly Route[] = [
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/checks",
    accepts: write,
    subrequests: 1,
    summary:
      "Report a check run at a commit (checks:write): {name, headOid, status?, conclusion?, detailsUrl?, externalId?, startedAt?, completedAt?, output?}. 201 with Ci.CheckVal. A conclusion completes it.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/checks/:id(\\d+)",
    accepts: read,
    subrequests: 1,
    summary: "One check run (checks:read).",
  },
  {
    aspect: "ci",
    method: "PATCH",
    path: "/ci/checks/:id(\\d+)",
    accepts: write,
    subrequests: 1,
    summary:
      "Update a check run (its creator, checks:write): status, conclusion, links, output. Its name and commit stay.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/checks",
    accepts: read,
    subrequests: 1,
    summary:
      "The newest check run per name at a commit (checks:read): by name, or with `order=state` failing first, then pending, then passing, each by name. Paged by `cursor` and `limit` (at most 100).",
  },
  {
    aspect: "ci",
    method: "POST",
    path: "/ci/statuses/:oid",
    accepts: write,
    subrequests: 1,
    summary:
      "Post a commit status (checks:write; tokens have no separate statuses permission yet): {state, context?, description?, targetUrl?}. 201 with Ci.StatusVal; at most 1000 per commit and context.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/statuses",
    accepts: read,
    subrequests: 1,
    summary:
      "The newest status per context at a commit, by context, paged by `cursor` (checks:read).",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/states",
    accepts: read,
    subrequests: 1,
    summary:
      "Each commit's rolled-up state over its check runs and statuses (checks:read): `oids`, 1 to 100 comma-separated commit ids. Ci.CommitState[] in their order; state null where nothing reported.",
  },
  {
    aspect: "ci",
    method: "GET",
    path: "/ci/commits/:oid/status",
    accepts: read,
    subrequests: 1,
    summary:
      "The combined status at a commit (checks:read): its state over every context, and the first 100, failing first.",
  },
];

export { CI_ROUTES };
