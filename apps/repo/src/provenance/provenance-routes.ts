// The provenance aspect's routes, within the repository's object `r<repoId>` (docs/api/provenance.md,
// "Attaching a session"). Reading provenance rides on the code reads (code-ops.ts joins it); the
// one write is attaching a session to commits githost recorded. can() once (one subrequest), then
// local SQL only.
import {
  FRONTS,
  job,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

const PROVENANCE_ROUTES: readonly Route[] = [
  {
    aspect: "provenance",
    method: "POST",
    path: "/provenance/sessions",
    accepts: [principal, job, service(FRONTS, "collab")],
    subrequests: 1,
    summary:
      '{commits: [sha, …≤100], session: <url>} (contents:write): attach a session to commits, all or nothing. Each must have a recorded push and no session yet, and the caller must be its pusher, that pusher\'s owner, or a repository admin: 403 or 422 with `commits` naming those at fault. 201 {session, via: "api", commits}.',
  },
];

export { PROVENANCE_ROUTES };
