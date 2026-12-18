// The claude aspect's routes (backend-routing), at an owner's object: what a container may do with its
// owner's Claude credential.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as LoginOps from "./claude-login-ops.ts";
import * as ClaudeOps from "./claude-ops.ts";

/** GET /claude: whether agents run in containers here, and whether one named could now. */
async function getHere(
  access: Account.ContextAccess,
  query: URLSearchParams,
): Promise<Response> {
  return AccountOps.json(await ClaudeOps.here(access, query.get("agent")));
}

/** POST /claude/spend: may this agent call Claude. */
async function postSpend(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  // No body: a container's start or a token count, with nothing to hold.
  const text = await request.text();
  const call = ClaudeOps.parseCall(
    text === "" ? null : await AccountOps.readJson(new Response(text)),
  );
  return AccountOps.json(await ClaudeOps.spend(access, call));
}

/** POST /claude-login/standing: may the container's agent hold its person's login (Claude.LoginStanding). */
async function postLoginStanding(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  // No body: the claim names the agent.
  await request.body?.cancel();
  return AccountOps.json(await LoginOps.standing(access));
}

export { getHere, postLoginStanding, postSpend };
