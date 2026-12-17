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
  {
    aspect: "spend",
    method: "GET",
    path: "/spend/rules",
    accepts: [service(FRONTS, "collab")],
    subrequests: 1,
    summary:
      "What the agents each rule here started have spent (issues:read, can() 1, githost#114): the `limit` largest rows (50 when none is asked, at most 200), largest first, each {kind, hook, agentId, ownerId, microUsd, turns, sessions, firstAt, lastAt}, and `more` when rows were left out. Unfiltered by whose money it is, as GET /spend: the reader asks auth which agents' budgets the viewer may read and shows only those. Web pages only, on the viewer's seal: never on api, MCP, record or search.",
  },
  {
    aspect: "spend",
    method: "POST",
    path: "/spend/rule",
    accepts: [service(["auth"], "usage/cause")],
    subrequests: 0,
    summary:
      "auth, acting for an agent after its usage report in a session a rule here started: its running totals in that rule's sessions ({ownerId, kind, hook, microUsd, turns, sessions, firstAt, lastAt}; hook \"\" for a kind without one), kept as the larger of each (firstAt the smaller), so a retry changes nothing. The rule is auth's record of what started the session, so it's kept without asking can(). 204. Never exported, and read only by the Agents tab.",
  },
];

export { SPEND_ROUTES };
