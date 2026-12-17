// REST v3's repository webhooks (GitHub's /repos/:owner/:repo/hooks): each one @githost/rest
// function on the caller's seal. The Repo object decides who may (hooks:admin), and answers Not
// Found to anyone else, a signed-out caller too, as GitHub and main do: so api passes every caller
// through and never answers 401 here.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import { HttpError } from "@githost/lib/http-error";
import * as Webhooks from "@githost/rest/webhooks";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const noContent = (): Response => new Response(null, { status: 204 });

/** The hooks' API base, for a new hook's Location. */
const hooksUrl = (origin: string, owner: string, name: string): string =>
  origin +
  "/api/v3/repos/" +
  encodeURIComponent(owner) +
  "/" +
  encodeURIComponent(name) +
  "/hooks";

/** @route GET /api/v3/repos/:owner/:repo/hooks */
async function getHooks(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Webhooks.listHooks(deps, owner, name));
}

/** @route POST /api/v3/repos/:owner/:repo/hooks */
async function postHook(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const made = await Webhooks.createHook(
    deps,
    owner,
    name,
    await bodyOf(call.request),
  );
  return json(made, 201, {
    Location: hooksUrl(deps.origin, owner, name) + "/" + String(made.id),
  });
}

/** @route GET /api/v3/repos/:owner/:repo/hooks/:hook_id */
async function getHook(
  call: RestCall,
  owner: string,
  name: string,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, READ_METER);
  return json(await Webhooks.getHook(deps, owner, name, id));
}

/** @route PATCH /api/v3/repos/:owner/:repo/hooks/:hook_id */
async function patchHook(
  call: RestCall,
  owner: string,
  name: string,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, WRITE_METER);
  return json(
    await Webhooks.updateHook(
      deps,
      owner,
      name,
      id,
      await bodyOf(call.request),
    ),
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/hooks/:hook_id */
async function deleteHook(
  call: RestCall,
  owner: string,
  name: string,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, WRITE_METER);
  await Webhooks.deleteHook(deps, owner, name, id);
  return noContent();
}

/** @route GET /api/v3/repos/:owner/:repo/hooks/:hook_id/config */
async function getHookConfig(
  call: RestCall,
  owner: string,
  name: string,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, READ_METER);
  return json(await Webhooks.getHookConfig(deps, owner, name, id));
}

/** @route PATCH /api/v3/repos/:owner/:repo/hooks/:hook_id/config */
async function patchHookConfig(
  call: RestCall,
  owner: string,
  name: string,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, WRITE_METER);
  return json(
    await Webhooks.updateHookConfig(
      deps,
      owner,
      name,
      id,
      await bodyOf(call.request),
    ),
  );
}

/** @route POST /api/v3/repos/:owner/:repo/hooks/:hook_id/pings */
async function postPing(
  call: RestCall,
  owner: string,
  name: string,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, WRITE_METER);
  await Webhooks.pingHook(deps, owner, name, id);
  return noContent();
}

/** @route GET /api/v3/repos/:owner/:repo/hooks/:hook_id/deliveries */
async function getDeliveries(
  call: RestCall,
  owner: string,
  name: string,
  hookId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const deps = await depsOf(call, READ_METER);
  const page = await Webhooks.listDeliveries(
    deps,
    owner,
    name,
    id,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/hooks/:hook_id/deliveries/:delivery_id */
async function getDelivery(
  call: RestCall,
  owner: string,
  name: string,
  hookId: string,
  deliveryId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const d = Webhooks.idOf(deliveryId);
  const deps = await depsOf(call, READ_METER);
  return json(await Webhooks.getDelivery(deps, owner, name, id, d));
}

/** @route POST /api/v3/repos/:owner/:repo/hooks/:hook_id/deliveries/:delivery_id/attempts */
async function postAttempt(
  call: RestCall,
  owner: string,
  name: string,
  hookId: string,
  deliveryId: string,
): Promise<Response> {
  const id = Webhooks.idOf(hookId);
  const d = Webhooks.idOf(deliveryId);
  const deps = await depsOf(call, WRITE_METER);
  await Webhooks.redeliver(deps, owner, name, id, d);
  return json({}, 202);
}

const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method not allowed",
  });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** @route /api/v3/repos/:owner/:repo/hooks */
async function routeHooks(
  call: RestCall,
  method: string,
  owner: string,
  name: string,
  s: readonly string[],
): Promise<Response> {
  const [, id, c, d, e] = s;
  if (s.length === 1) {
    if (method === "GET") return await getHooks(call, owner, name);
    if (method === "POST") return await postHook(call, owner, name);
    return notAllowed();
  }
  if (id === undefined) return notFound();
  if (s.length === 2) {
    if (method === "GET") return await getHook(call, owner, name, id);
    if (method === "PATCH") return await patchHook(call, owner, name, id);
    if (method === "DELETE") return await deleteHook(call, owner, name, id);
    return notAllowed();
  }
  if (s.length === 3 && c === "config") {
    if (method === "GET") return await getHookConfig(call, owner, name, id);
    if (method === "PATCH") return await patchHookConfig(call, owner, name, id);
    return notAllowed();
  }
  if (s.length === 3 && c === "pings")
    return method === "POST"
      ? await postPing(call, owner, name, id)
      : notAllowed();
  if (s.length === 3 && c === "deliveries")
    return method === "GET"
      ? await getDeliveries(call, owner, name, id)
      : notAllowed();
  if (s.length === 4 && c === "deliveries" && d !== undefined)
    return method === "GET"
      ? await getDelivery(call, owner, name, id, d)
      : notAllowed();
  if (
    s.length === 5 &&
    c === "deliveries" &&
    d !== undefined &&
    e === "attempts"
  )
    return method === "POST"
      ? await postAttempt(call, owner, name, id, d)
      : notAllowed();
  return notFound();
}

export { routeHooks };
