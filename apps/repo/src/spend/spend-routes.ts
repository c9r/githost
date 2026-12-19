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
      "auth, acting for an agent after it spent: what it has spent on one issue here from one budget so far ({ownerId, budgetId, chain, issue: {number} | {path}, microUsd, at}; `chain` from auth's own record of the agent, at most 8), kept as the larger, so a retry changes nothing. Kept only when the issue exists here and the agent can read this repository now (canNow(issues:read) for the claim's agent with that chain, as its own seal would, 1); otherwise `accepted: false`, and auth counts that money as not said. Never exported, and read only by the standing page and the issue sidebar.",
  },
  {
    aspect: "spend",
    method: "GET",
    path: "/spend/rules",
    accepts: [service(FRONTS, "collab")],
    subrequests: 1,
    summary:
      "What the agents each rule here started have spent (issues:read, can() 1, githost#114): the `limit` largest rows (50 when none is asked, at most 200), largest first, each {kind, rule, agentId, budgetId, ownerId, microUsd, weekMicroUsd, at} (`weekMicroUsd` of it in the last 7 days, UTC), and `more` when rows were left out. Unfiltered by whose money it is, as GET /spend: the reader asks auth which agents' budgets the viewer may read and shows only those. Web pages only, on the viewer's seal: never on api, MCP, record or search.",
  },
  {
    aspect: "spend",
    method: "POST",
    path: "/spend/rule",
    accepts: [service(["auth"], "usage/cause")],
    subrequests: 0,
    summary:
      "auth, acting for an agent after it spent in a session a rule here started: what it has spent in that rule's sessions from one budget so far ({ownerId, budgetId, kind, rule, microUsd, at}; `rule` the rule's name here, opaque, \"\" for a kind without one), kept as the larger, so a retry changes nothing. The rule is auth's record of what started the session, so it's kept without asking can(). What it grew by is kept as today's too, for a week. 204. Never exported, and read only by the Overview's \"Starts agents here\".",
  },
  {
    aspect: "spend",
    method: "POST",
    path: "/spend/spent",
    accepts: [service(["auth"], "usage/goal")],
    subrequests: 1,
    summary:
      "auth, acting for an agent at work on an issue here when the budget it spends from was used up ({ownerId, budgetId, chain, issue: {number} | {path}, funded}): the event `budget.spent`, which the repository's hooks and webhooks hear, naming the agent and the issue and no amount. Only when the issue exists here and the agent can read this repository now (as POST /spend/goal, 1), and once for each `funded` (when money last came in), so a retry says nothing more. 204.",
  },
];

export { SPEND_ROUTES };
