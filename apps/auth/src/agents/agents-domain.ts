// The agents aspect's routes at an agent's own object (backend-routing): its grant.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AgentsOps from "./agents-ops.ts";

/** GET /grant: the agent itself or its owner. */
function getGrant(access: Account.ContextAccess): Response {
  return AccountOps.json(AgentsOps.getGrant(access));
}

/** PUT /grant: its owner narrows it; delivered to the home Tenant before this answers. */
async function putGrant(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const now = Date.now();
  const body = AgentsOps.parseGrantBody(
    await AccountOps.readJson(request),
    now,
  );
  return AccountOps.json(await AgentsOps.setGrant(access, body, now));
}

export { getGrant, putGrant };
