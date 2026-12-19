// The overlaps aspect's route, within the repository's object `r<repoId>`: can() once (one
// subrequest), then local SQL. Anyone who can read the repository can see who else is changing
// its files.
import {
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

const OVERLAPS_ROUTES: readonly Route[] = [
  {
    aspect: "overlaps",
    method: "GET",
    path: "/overlaps",
    // The caller's own credential, or a front's read on the caller's seal (mcp's `overlaps`).
    accepts: [principal, service(FRONTS, "collab")],
    subrequests: 1,
    summary:
      'Who else is changing the same files (contents:read), exactly one of: ?ref= (a branch or full ref; optionally &path= one of its paths) for other open work on its paths, its own line of work left out, Overlaps.Page; ?path= for every open branch and pull request changing it, Overlaps.Page; ?pull= for that pull request\'s "also changing these files", one group per other ref, Overlaps.Groups. ≤50 rows (≤20 groups), newest push first, from the 100 most recently pushed open branches (`older` when there are others; `more` when there may be more).',
  },
];

export { OVERLAPS_ROUTES };
