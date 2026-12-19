// REST v3's deployments, deployment statuses and environments (docs/api/repositories.md
// "Deployments"): each one @githost/rest function on the caller's seal; the Repo object decides who
// may. An environment's name is one path segment, its slashes encoded (%2F), as GitHub's is.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS); each
// route's sum in routes.ts.
import { credentialed } from "@githost/rest/names";
import { HttpError } from "@githost/lib/http-error";
import type { Deps } from "@githost/rest/deps";
import * as Deployments from "@githost/rest/deployments";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** A path's id (a deployment's, a status's): 404 for anything else, as GitHub answers. */
function idOf(segment: string): number {
  const n = Number(segment);
  if (!/^[1-9]\d{0,15}$/.test(segment) || !Number.isSafeInteger(n))
    throw notFound();
  return n;
}

/** A write's deps: 401 for a stranger, before the body is read. */
async function writing(call: RestCall): Promise<Deps> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  return deps;
}

/** A filter from the query string: undefined when absent or empty. */
function filterOf(url: URL, name: string): string | undefined {
  const v = url.searchParams.get(name);
  return v === null || v === "" ? undefined : v;
}

/** @route GET /api/v3/repos/:owner/:repo/deployments */
async function getDeployments(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Deployments.listDeployments(
    deps,
    owner,
    name,
    {
      sha: filterOf(call.url, "sha"),
      ref: filterOf(call.url, "ref"),
      task: filterOf(call.url, "task"),
      environment: filterOf(call.url, "environment"),
    },
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route POST /api/v3/repos/:owner/:repo/deployments */
async function postDeployment(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writing(call);
  const made = await Deployments.createDeployment(
    deps,
    owner,
    name,
    await bodyOf(call.request),
  );
  return json(made, 201, { Location: made.url });
}

/** @route GET /api/v3/repos/:owner/:repo/deployments/:deployment_id */
async function getDeployment(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Deployments.getDeployment(deps, owner, name, idOf(id)));
}

/** @route DELETE /api/v3/repos/:owner/:repo/deployments/:deployment_id */
async function deleteDeployment(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await writing(call);
  await Deployments.deleteDeployment(deps, owner, name, idOf(id));
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/repos/:owner/:repo/deployments/:deployment_id/statuses */
async function getStatuses(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Deployments.listStatuses(
    deps,
    owner,
    name,
    idOf(id),
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route POST /api/v3/repos/:owner/:repo/deployments/:deployment_id/statuses */
async function postStatus(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await writing(call);
  const made = await Deployments.createStatus(
    deps,
    owner,
    name,
    idOf(id),
    await bodyOf(call.request),
  );
  return json(made, 201, { Location: made.url });
}

/** @route GET /api/v3/repos/:owner/:repo/deployments/:deployment_id/statuses/:status_id */
async function getStatus(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
  statusId: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(
    await Deployments.getStatus(deps, owner, name, idOf(id), idOf(statusId)),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/environments */
async function getEnvironments(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(
    await Deployments.listEnvironments(
      deps,
      owner,
      name,
      pageQueryOf(call.url),
    ),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/environments/:environment_name */
async function getEnvironment(
  call: RestCall,
  owner: string,
  name: string,
  environment: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Deployments.getEnvironment(deps, owner, name, environment));
}

/** @route PUT /api/v3/repos/:owner/:repo/environments/:environment_name */
async function putEnvironment(
  call: RestCall,
  owner: string,
  name: string,
  environment: string,
): Promise<Response> {
  const deps = await writing(call);
  // No body at all is an empty one (bodyOf), as GitHub takes the PUT.
  return json(
    await Deployments.putEnvironment(
      deps,
      owner,
      name,
      environment,
      await bodyOf(call.request),
    ),
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/environments/:environment_name */
async function deleteEnvironment(
  call: RestCall,
  owner: string,
  name: string,
  environment: string,
): Promise<Response> {
  const deps = await writing(call);
  await Deployments.deleteEnvironment(deps, owner, name, environment);
  return new Response(null, { status: 204 });
}

export {
  getDeployments,
  postDeployment,
  getDeployment,
  deleteDeployment,
  getStatuses,
  postStatus,
  getStatus,
  getEnvironments,
  getEnvironment,
  putEnvironment,
  deleteEnvironment,
};
