// Decisions on REST v3 (main's api/decisions.ts) and the decisions asked of the caller across
// repositories (main's api/user-decisions.ts): each one @githost/rest decisions function on the
// caller's seal. Who may read, ask or act is the Repo object's decision on that seal
// (decisions-http.ts); api checks only that a write has a caller, before the body is read.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS, 3).
import { HttpError } from "@githost/lib/http-error";
import * as Decisions from "@githost/rest/decisions";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import { json, tellingLeftOut } from "./rest-http.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const unauthenticated = (): HttpError =>
  new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "Requires authentication",
  });

/** A decision's id in the path: 404 for anything else, as GitHub answers. */
function idOf(segment: string): number {
  const n = Number(segment);
  if (!/^[1-9]\d{0,15}$/.test(segment) || !Number.isSafeInteger(n))
    throw notFound();
  return n;
}

/** @route GET /api/v3/repos/:owner/:repo/decisions */
async function getDecisions(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Decisions.listDecisions(
    deps,
    owner,
    name,
    call.url.searchParams,
  );
  return json(page.items, 200, { "X-Total-Count": String(page.total) });
}

/** @route POST /api/v3/repos/:owner/:repo/decisions */
async function postDecision(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  if (deps.viewer === undefined) throw unauthenticated();
  const body = await bodyOf(call.request);
  return json(await Decisions.askDecision(deps, owner, name, body), 201);
}

/** @route GET /api/v3/repos/:owner/:repo/decisions/:id */
async function getDecision(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const n = idOf(id);
  const deps = await depsOf(call, READ_METER);
  return json(await Decisions.getDecision(deps, owner, name, n));
}

/** @route POST /api/v3/repos/:owner/:repo/decisions/:id */
async function postDecisionAct(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const n = idOf(id);
  const deps = await depsOf(call, WRITE_METER);
  if (deps.viewer === undefined) throw unauthenticated();
  const body = await bodyOf(call.request);
  const decision = await Decisions.actOnDecision(deps, owner, name, n, body);
  const answers = body["action"] === "approve" || body["action"] === "feedback";
  return tellingLeftOut(
    json(decision),
    owner + "/" + name,
    answers ? [body["note"]] : [],
  );
}

/** @route GET /api/user/decisions */
async function getUserDecisions(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  if (deps.viewer === undefined) throw unauthenticated();
  return json(await Decisions.userDecisions(deps, call.url.searchParams));
}

export {
  getDecision,
  getDecisions,
  getUserDecisions,
  postDecision,
  postDecisionAct,
};
