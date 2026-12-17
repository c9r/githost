// Commits made on the caller's behalf, as REST v3 takes them (@githost/rest/contents): POST /files,
// and GitHub's PUT and DELETE contents/*path. A write: the core bucket's unit and a write's count,
// on the caller's seal; the Repo object decides contents:write on the branch (commits-http.ts).
//
// Subrequests: the caller (CALLER_CALLS), then rest's own (BOUNDS: the repository's row, the commit).
import * as Contents from "@githost/rest/contents";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/**
 * A commit's body at most: MAX_BYTES (1 MiB) of content as Base64 grows by a third, with room for
 * up to MAX_EDITS paths, bases and the message.
 */
const FILES_BODY_BYTES = 2 * 1024 * 1024;

/** @route POST /api/v3/repos/:owner/:repo/files */
async function postFiles(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const body = await bodyOf(call.request, FILES_BODY_BYTES);
  const out = await Contents.postFiles(deps, owner, name, body);
  return json(out.body, out.status);
}

/** @route PUT /api/v3/repos/:owner/:repo/contents/*path */
async function putContents(
  call: RestCall,
  owner: string,
  name: string,
  path: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const body = await bodyOf(call.request, FILES_BODY_BYTES);
  const out = await Contents.putContents(deps, owner, name, path, body);
  return json(out.body, out.status);
}

/** @route DELETE /api/v3/repos/:owner/:repo/contents/*path */
async function deleteContents(
  call: RestCall,
  owner: string,
  name: string,
  path: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const body = await bodyOf(call.request);
  return json(await Contents.deleteContents(deps, owner, name, path, body));
}

export { deleteContents, postFiles, putContents };
