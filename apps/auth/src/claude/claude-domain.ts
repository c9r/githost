// The claude aspect's routes (backend-routing), at an owner's object: its Claude key, and a
// container's leave to spend on it.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as LoginOps from "./claude-login-ops.ts";
import * as ClaudeOps from "./claude-ops.ts";

/** PUT /claude-key: give a key, or replace the one there. */
async function putKey(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = ClaudeOps.parseKeyBody(await AccountOps.readJson(request));
  return AccountOps.json(await ClaudeOps.putKey(access, body, Date.now()));
}

/** GET /claude-key: whether there is one. */
async function getKey(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await ClaudeOps.getKey(access));
}

/** DELETE /claude-key: forget it. */
async function deleteKey(access: Account.ContextAccess): Promise<Response> {
  await ClaudeOps.removeKey(access);
  return new Response(null, { status: 204 });
}

/** POST /claude/spend: may this agent call Claude, and with what key. */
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

export { deleteKey, getKey, postLoginStanding, postSpend, putKey };
