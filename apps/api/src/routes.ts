// Every route the api Worker serves, with what it accepts and its subrequest bound (lib's
// route-table; system-design.md, "Each route declares what it accepts"). api is a front: its routes
// take a raw bearer (an account's credential, which auth's verify turns into a seal, or the
// acceptance interface's ACCEPTANCE_TOKEN, which api checks itself) and turn it into service
// claims. config's `limits.subrequests` for api is the most of these (resources.ts).
import { maxSubrequests, raw, type Route } from "@githost/lib/route-table";

/**
 * The most pages of the ref log one acceptance log request reads (each repo's LOG_LIMIT_MAX,
 * 1,000, updates). Here, not in acceptance.ts, so the table config reads has no runtime imports.
 */
export const LOG_PAGES = 5;

/**
 * An authenticated caller's fixed calls before its route's own: the limiter (two when a cached seal
 * no longer opens: its credential's bucket, then its address's) and auth's verify on a cache miss.
 */
const CALLER_CALLS = 2 + 1;

const ACCEPTANCE_ROUTES: readonly Route[] = [
  {
    aspect: "acceptance",
    method: "POST",
    path: "/acceptance/agents",
    accepts: [raw],
    subrequests: 1,
    summary:
      "ACCEPTANCE_TOKEN, then auth's POST /service/acceptance/agents with S(api, acceptance) (1): 201 {name, token}; 400 invalid name, 409 agent exists.",
  },
  {
    aspect: "acceptance",
    method: "POST",
    path: "/acceptance/repos",
    accepts: [raw],
    subrequests: 4,
    summary:
      "ACCEPTANCE_TOKEN, then the writers and readers by login, one directory query (≤1); repo's POST /repos (1); their grants, one Tenant POST /reach/access/:repoId, tried once more if it fails (≤2). 201 {url}; 502 when granting fails twice; 400 invalid name or lists, 422 unknown names (nothing made), 409 repo exists.",
  },
  {
    aspect: "acceptance",
    method: "GET",
    path: "/acceptance/repos/:name/log",
    accepts: [raw],
    subrequests: 1 + LOG_PAGES + 1,
    summary:
      "ACCEPTANCE_TOKEN, then the repository by name (1), the ref log oldest first in pages of 1,000 (≤LOG_PAGES; longer is refused whole) and the updates' agents named in one directory batch (≤1). 200 [{agent, ref, old, new}]; 404 not found.",
  },
];

const ADMIN_ROUTES: readonly Route[] = [
  {
    aspect: "admin",
    method: "POST",
    path: "/api/admin/signin/links",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "{login, hours?}: the caller (the limiter, auth's verify on a miss), then auth's POST /service/signin/links with S(api, admin) for the caller (1), which checks they're a site administrator. 201 {login, url, expiresAt}.",
  },
  {
    aspect: "admin",
    method: "DELETE",
    path: "/api/admin/signin/links/:login",
    accepts: [raw],
    subrequests: CALLER_CALLS + 1,
    summary:
      "The caller, then auth's DELETE /service/signin/links/:login with S(api, admin) for the caller (1). 204, or 404 when the person has no link.",
  },
];

const API_ROUTES: readonly Route[] = [...ACCEPTANCE_ROUTES, ...ADMIN_ROUTES];

/** api's `limits.subrequests`: its worst route. */
function apiMaxSubrequests(): number {
  return maxSubrequests(API_ROUTES, []);
}

export { ACCEPTANCE_ROUTES, ADMIN_ROUTES, API_ROUTES, apiMaxSubrequests };
