// The merged reads' routes, in repo's service scope (no Domain entered). The fronts call them with
// their service claims `on` the reader's seal (or anonymous); the merge carries that seal to every
// Tenant it reads, and each Tenant ranks for the principal it verified. Bounds are
// org-views-design.md's, with Cache API calls counted.

import { FRONTS, service, type Route } from "@githost/lib/route-table";

const READS_ROUTES: readonly Route[] = [
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/repos",
    accepts: [service(FRONTS, "reads")],
    subrequests: 4,
    summary:
      "The reader's repositories, merged (?cursor=&limit=): tenant lookup, home, one sources child, and a refreshed signature written home after a miss.",
  },
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/reviews",
    accepts: [service(FRONTS, "reads")],
    subrequests: 4,
    summary:
      "The reader's reviews, merged (?filter=&state=&cursor=&limit=), narrowed by a search's qualifiers as the Tenant's /reviews takes them; ?count=1 sums each source's count on a first page. With ?repoId=, that repository's reviews from its own Tenant, as it ranks the reader (a stranger too).",
  },
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/events",
    accepts: [service(FRONTS, "reads")],
    subrequests: 8,
    summary:
      "The reader's events, merged, newest first (?cursor=&limit=, a page to 400, the tail to 100; &wait= with the tail): 4 for a page, and with the long-poll 2 per later probe (3 probes). With ?repoId=, that repository's from its own Tenant, as it ranks the reader (a stranger too). 410 cursor-gone outside the window.",
  },
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/search",
    accepts: [service(FRONTS, "reads")],
    subrequests: 5,
    summary:
      "Repository search over the reader's home and sources (?q=&cursor=&limit=); with rank=bm25, also the fact stores' tree (one call), scored together by BM25.",
  },
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/assignable",
    accepts: [service(FRONTS, "reads")],
    subrequests: 4,
    summary:
      "A repository's assignee picker (?owner=&name=&q=&limit=): the directory's repository (and an agent owner's person), its Tenant's ids, the directory's names.",
  },
  {
    aspect: "reads",
    method: "POST",
    path: "/reads/readable",
    whileStopped: true,
    accepts: [service(FRONTS, "reads")],
    subrequests: 6,
    summary:
      "{names, ids: ≤100 owner/names and repository ids in all}: those the reader reads, each with its Tenant's entry; a hidden one is absent like a missing one: the directory's batch, an agent owner's person, and each owner's Tenant (≤4), or ≤4 parts past that.",
  },
  {
    aspect: "reads",
    method: "POST",
    path: "/reads/readable/part",
    whileStopped: true,
    accepts: [service(["repo"], "readable")],
    subrequests: 4,
    summary:
      "The readable read's child: per Tenant, its by-name read on the reader's seal (≤4), or ≤4 parts past that.",
  },
  {
    aspect: "reads",
    method: "POST",
    path: "/reads/named",
    whileStopped: true,
    accepts: [service(FRONTS, "reads")],
    subrequests: 14,
    summary:
      "{refs: ≤100 of {owner, name, number or path}}: the title and state of each issue, pull request or issue file, for the reader, or of public repositories for a stranger; one they can't see is absent like a missing one. The readable read (≤6), then each of the first 8 repositories on the reader's seal (1 each); those past them, or that didn't answer, are `unread`.",
  },
  {
    aspect: "reads",
    method: "POST",
    path: "/reads/sources",
    whileStopped: true,
    accepts: [service(["repo"], "sources")],
    subrequests: 8,
    summary:
      "The merge's child: per source, a cache read and at most one call (≤ 4 sources), or ≤ 4 grandchildren past that.",
  },
];

export { READS_ROUTES };
