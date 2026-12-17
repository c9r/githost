// The spend aspect's routes, within the repository's object `r<repoId>` (program #389): what each agent
// spent on each issue here, told by auth. can() once for the agent (one subrequest), then local SQL.
import { type Route, service } from "@githost/lib/route-table";

const SPEND_ROUTES: readonly Route[] = [
  {
    aspect: "spend",
    method: "POST",
    path: "/spend/goal",
    accepts: [service(["auth"], "usage/goal")],
    subrequests: 1,
    summary:
      "auth, acting for an agent after its usage report: its running totals on one issue here ({ownerId, issue: {number} | {path}, microUsd, turns, lastAt}), kept as the larger of each, so a retry changes nothing. Kept only when the issue exists here and the agent can read this repository now (can(issues:read) for the claim's agent, 1); otherwise `accepted: false`, and auth counts that money as not said. Never exported, and read only by the standing page and the issue sidebar.",
  },
];

export { SPEND_ROUTES };
