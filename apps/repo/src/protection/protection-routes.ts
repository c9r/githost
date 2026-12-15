// The protection aspect's routes within the repository's object `r<repoId>`: branch protection rules,
// each read and written by whoever may change the repository's settings (settings:write, maintain).
// A pattern travels as one path segment, its slashes encoded (`release%2F*`).
import {
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

const settings = [principal, COLLAB];

const PROTECTION_ROUTES: readonly Route[] = [
  {
    aspect: "protection",
    method: "GET",
    path: "/protection",
    accepts: settings,
    subrequests: 1,
    summary:
      "Every protected pattern with its rule, in the order they were protected (settings:write): at most 100 Protection.Val.",
  },
  {
    aspect: "protection",
    method: "GET",
    path: "/protection/:pattern",
    accepts: settings,
    subrequests: 1,
    summary:
      "The rule written for exactly this pattern (settings:write). 404 when it isn't protected.",
  },
  {
    aspect: "protection",
    method: "PUT",
    path: "/protection/:pattern",
    accepts: settings,
    subrequests: 2,
    summary:
      "Write the pattern's rule, protecting it if it wasn't (settings:write): Protection.RuleWrite, bypass teams by slug. 200 with Protection.Val. Open pulls, auto-merge and merge queues it covers are redone in the background.",
  },
  {
    aspect: "protection",
    method: "DELETE",
    path: "/protection/:pattern",
    accepts: settings,
    subrequests: 1,
    summary:
      "Unprotect the pattern (settings:write). 204; 404 when it isn't protected.",
  },
];

export { PROTECTION_ROUTES };
