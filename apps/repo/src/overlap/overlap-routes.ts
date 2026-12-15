// The overlap aspect's route, within the repository's object `r<repoId>`: can() once (one
// subrequest), then local SQL. Anyone who can read the repository can see who else is changing
// its files.
import { principal, type Route } from "@githost/lib/route-table";

const OVERLAP_ROUTES: readonly Route[] = [
  {
    aspect: "overlap",
    method: "GET",
    path: "/overlaps",
    accepts: [principal],
    subrequests: 1,
    summary:
      'Who else is changing the same files (contents:read), exactly one of: ?ref= (a branch or full ref; optionally &path= one of its paths) for other open work on its paths, its own line of work left out, Overlap.Page; ?path= for every open branch and pull request changing it, Overlap.Page; ?pull= for that pull request\'s "also changing these files", one group per other ref, Overlap.Groups. Newest push first, ≤50 rows (`more` when there were more).',
  },
];

export { OVERLAP_ROUTES };
