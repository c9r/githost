// The push hooks aspect's routes, within the repository's object `r<repoId>` (docs/using/mods.md):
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
      "?per_page=&before= (contents:read): the registration with who landed its register.ts and what its mods may do, the day's registrations, and the newest runs (≤ per_page, 1..100, default 30) older than run `before` (a safe integer, else 422), and one more when there are more; a run about a draft release only for those who can write.",
  },
  {
    aspect: "pushhooks",
    method: "POST",
    path: "/push-hooks/start-answer",
    accepts: [service(["auth"], "pushhooks/start")],
    subrequests: 0,
    summary:
      "auth's answer to a hook's `$.start` ({key, session, why}: a session started, or why not), recorded on the hook's run once per key; a repeat or an unknown key changes nothing. 204; 400 for a body that isn't one.",
  },
];

export { PUSH_HOOKS_ROUTES };
