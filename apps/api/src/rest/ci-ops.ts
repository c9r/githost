// REST v3's CI writes and branch protection (docs/api/v3.md): a check run, a commit status, and a
// branch's protection rule, each one @githost/rest function on the caller's seal; the Repo object
// decides who may. api checks only that a write has a caller, and adds GitHub's status codes.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), each
// route's sum in routes.ts.
import { HttpError } from "@githost/lib/http-error";
import * as Ci from "@githost/rest/ci";
import type { Deps } from "@githost/rest/deps";
import * as Protection from "@githost/rest/protection";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

/** A write's deps and body: 401 for a stranger, before the body is read. */
async function writing(
  call: RestCall,
): Promise<{ readonly deps: Deps; readonly body: Ci.Body }> {
  const deps = await depsOf(call, WRITE_METER);
  if (deps.viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return { deps, body: await bodyOf(call.request) };
}

/** @route POST /api/v3/repos/:owner/:repo/check-runs */
async function postCheckRun(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  const c = await Ci.createCheckRun(deps, owner, name, body);
  return json(c, 201, { Location: c.url });
}

/** @route POST /api/v3/repos/:owner/:repo/statuses/:sha */
async function postStatus(
  call: RestCall,
  owner: string,
  name: string,
  sha: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  return json(await Ci.createCommitStatus(deps, owner, name, sha, body), 201);
}

/** @route PUT /api/v3/repos/:owner/:repo/branches/:branch/protection */
async function putProtection(
  call: RestCall,
  owner: string,
  name: string,
  branch: string,
): Promise<Response> {
  const { deps, body } = await writing(call);
  return json(await Protection.putProtection(deps, owner, name, branch, body));
}

/** @route GET /api/v3/repos/:owner/:repo/branches/:branch/protection */
async function getProtection(
  call: RestCall,
  owner: string,
  name: string,
  branch: string,
): Promise<Response> {
  return json(
    await Protection.getProtection(
      await depsOf(call, READ_METER),
      owner,
      name,
      branch,
    ),
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/branches/:branch/protection */
async function deleteProtection(
  call: RestCall,
  owner: string,
  name: string,
  branch: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  if (deps.viewer === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  await Protection.deleteProtection(deps, owner, name, branch);
  return new Response(null, { status: 204 });
}

export {
  deleteProtection,
  getProtection,
  postCheckRun,
  postStatus,
  putProtection,
};
