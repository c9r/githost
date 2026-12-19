// The goal aspect's routes (backend-routing), at an agent's own object.
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as GoalOps from "./goal-ops.ts";

/** GET /goal. */
async function getGoal(access: Account.ContextAccess): Promise<Response> {
  return AccountOps.json(await GoalOps.read(access));
}

/** PUT /goal. */
async function putGoal(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = GoalOps.parseSetBody(await AccountOps.readJson(request));
  return AccountOps.json(await GoalOps.set(access, body, Date.now()));
}

/** GET /goal/history. */
async function getHistory(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(await GoalOps.history(access, url));
}

/** POST /goal/claim. */
async function postClaim(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = GoalOps.parseClaimBody(await AccountOps.readJson(request));
  return AccountOps.json(GoalOps.claim(access, body, Date.now()));
}

/** POST /goal/calls. */
async function postCall(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = GoalOps.parseCallBody(await AccountOps.readJson(request));
  return AccountOps.json(await GoalOps.call(access, body, Date.now()), 201);
}

/** POST /goal/turn. */
async function postTurn(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = GoalOps.parseTurnBody(await AccountOps.readJson(request));
  return AccountOps.json(GoalOps.turn(access, body, Date.now()));
}

/** POST /goal/rest. */
async function postRest(
  access: Account.ContextAccess,
  request: Request,
): Promise<Response> {
  const body = GoalOps.parseRestBody(await AccountOps.readJson(request));
  GoalOps.rest(access, body, Date.now());
  return new Response(null, { status: 204 });
}

export {
  getGoal,
  getHistory,
  postCall,
  postClaim,
  postRest,
  postTurn,
  putGoal,
};
