// The Network Domain's routes (forks.md, "The ledger"). Paths are within the object, `n<rootId>`.
// Only repo calls them, under S(repo, "network"); each makes no subrequest.
import { service, type Route } from "@githost/lib/route-table";

const NETWORK = service(["repo"], "network");

const NETWORK_ROUTES: readonly Route[] = [
  {
    aspect: "network",
    method: "POST",
    path: "/borrow",
    accepts: [NETWORK],
    subrequests: 0,
    summary:
      "{holder, keys} (≤ 1000): the holder borrows each key (its own are skipped). 204. A fork's creation, and a refs copy step that met a newer pack.",
  },
  {
    aspect: "network",
    method: "POST",
    path: "/release",
    accepts: [NETWORK],
    subrequests: 0,
    summary:
      "{holder, keys} (≤ 1000) → {deletable}: the keys no one holds any longer, for the caller to delete. An owner's key still borrowed becomes an orphan, deleted with its last borrow.",
  },
];

export { NETWORK, NETWORK_ROUTES };
