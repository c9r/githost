// The record summary (docs/api/projects.md): a repository's record page, the root's or a project's,
// as @githost/rest/record shapes it, on the caller's seal. The Repo object decides who may read
// it (contents:read) and whose for-you lines it shows (a repository admin's).
//
// Subrequests: the caller (CALLER_CALLS), then rest getRecord's or getProjects' own (3 each).
import * as Record_ from "@githost/rest/record";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** @route GET /api/repos/:owner/:repo/record */
async function getRecord(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const q = call.url.searchParams;
  const project = (q.get("project") ?? "").replace(/^\/+|\/+$/g, "");
  const brief = q.get("brief") === "true" || q.get("brief") === "1";
  return json(
    await Record_.getRecord(
      await depsOf(call, READ_METER),
      owner,
      name,
      project,
      brief,
    ),
  );
}

/** @route GET /api/repos/:owner/:repo/projects */
async function getProjects(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const q = call.url.searchParams;
  const trim = (v: string) => v.replace(/^\/+|\/+$/g, "");
  const path = q.get("path");
  return json(
    await Record_.getProjects(await depsOf(call, READ_METER), owner, name, {
      path: path === null ? null : trim(path),
      under: trim(q.get("under") ?? ""),
      after: q.get("after"),
    }),
  );
}

/** @route POST /api/repos/:owner/:repo/projects */
async function postProject(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  return json(
    await Record_.createProject(deps, owner, name, await bodyOf(call.request)),
    201,
  );
}

/** `?project=`: a project's path, the root's when empty; slashes around it are ignored. */
function projectOf(call: RestCall): string {
  return (call.url.searchParams.get("project") ?? "").replace(/^\/+|\/+$/g, "");
}

/** @route GET /api/repos/:owner/:repo/issues/schema */
async function getIssueSchema(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  return json(
    await Record_.getIssueSchema(
      await depsOf(call, READ_METER),
      owner,
      name,
      projectOf(call),
    ),
  );
}

/** @route GET /api/repos/:owner/:repo/issues/counts */
async function getValueCounts(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  return json(
    await Record_.getValueCounts(
      await depsOf(call, READ_METER),
      owner,
      name,
      projectOf(call),
    ),
  );
}

/** @route POST /api/repos/:owner/:repo/conversations */
async function postConversations(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  return json(
    await Record_.openConversations(
      deps,
      owner,
      name,
      await bodyOf(call.request),
    ),
    201,
  );
}

export {
  getIssueSchema,
  getProjects,
  getRecord,
  getValueCounts,
  postConversations,
  postProject,
};
