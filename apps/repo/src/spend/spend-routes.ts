// The spend aspect's routes, within the repository's object `r<repoId>` (program #389): what each agent
// spent on each issue here, told by auth. can() once for the agent (one subrequest), then local SQL.
import { FRONTS, type Route, service } from "@githost/lib/route-table";

const SPEND_ROUTES: readonly Route[] = [
  {
    aspect: "spend",
    method: "GET",
    path: "/spend",
    accepts: [service(FRONTS, "collab")],
    subrequests: 1,
    summary:
      "What agents spent on issues here (issues:read, can() 1): the `limit` largest rows (50 when none is asked, at most 200), or one issue's by `number` or `path`, largest first, each {issue, title, agentId, budgetId, ownerId, microUsd, at}, an agent's spend from two budgets in two rows, and `more` when rows were left out. Unfiltered by whose money it is: the reader asks auth which agents' budgets the viewer may read (requireBudgetReader) and shows only those. Web pages only, on the viewer's seal (rev-auth): never on api, MCP, record or search, since the rows are every agent's, unfiltered.",
  },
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
