// The usage aspect's routes (backend-routing), at an agent's own object: its plugin's reports, the
// engine's count of its calls, and what it spent by goal and by day.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as UsageOps from "./usage-ops.ts";

/** POST /session/usage: the agent reports its turns' usage. */
async function postUsage(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = UsageOps.parseUsageBody(await AccountOps.readJson(request));
  return AccountOps.json(await UsageOps.reportUsage(access, body, Date.now()));
}

/** POST /usage/claude: what one call to Claude used, counted at the engine's door. */
async function postClaude(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = UsageOps.parseClaudeUsed(await AccountOps.readJson(request));
  await UsageOps.claudeUsed(access, body, Date.now());
  return AccountOps.json({});
}

/** GET /usage/goals?limit=: its spend by what its sessions were set on. */
async function getGoals(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(await UsageOps.getGoals(access, url.searchParams));
}

/** GET /usage/days?days=: what it used and spent by day. */
async function getDays(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    await UsageOps.getDays(access, url.searchParams, Date.now()),
  );
}

export { getDays, getGoals, postClaude, postUsage };
