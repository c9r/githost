// The ranked search tree's route, in repo's service scope. Only repo calls it: the root (the
// merged reads' search) and the tree's own nodes, on an anonymous `rank` seal, since every fact
// store holds public repositories only.

import { service, type Route } from "@githost/lib/route-table";

const RANK_ROUTES: readonly Route[] = [
  {
    aspect: "rank",
    method: "POST",
    path: "/rank/search",
    whileStopped: true,
    accepts: [service(["repo"], "rank")],
    subrequests: 8,
    summary:
      "A node of the ranked search tree: each of ≤ 8 fact stores in one D1 batch, or ≤ 8 child nodes past that; statistics summed, candidates trimmed to K.",
  },
];

export { RANK_ROUTES };
