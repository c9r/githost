// The push hooks aspect's routes, within the repository's object `r<repoId>` (docs/using/hooks.md):
// what register.ts registered, the day's registrations, and the runs githost witnessed. can() once
// (one subrequest), then local SQL.
import {
  FRONTS,
  job,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

const PUSH_HOOKS_ROUTES: readonly Route[] = [
  {
    aspect: "pushhooks",
    method: "GET",
    path: "/push-hooks",
    accepts: [principal, job, service(FRONTS, "collab")],
    subrequests: 1,
    summary:
      "?per_page=&before= (contents:read): the registration with who landed its register.ts, the day's registrations, and the newest runs (≤ per_page, 1..100, default 30) older than run `before` (a safe integer, else 422), and one more when there are more; a run about a draft release only for those who can write.",
  },
];

export { PUSH_HOOKS_ROUTES };
