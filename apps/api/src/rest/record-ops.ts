// The record summary (docs/api/projects.md): a repository's record page, the root's or a project's,
// as @githost/rest/record shapes it, on the caller's seal. The Repo object decides who may read
// it (contents:read) and whose for-you lines it shows (a repository admin's).
//
// Subrequests: the caller (CALLER_CALLS), then rest getRecord's own (BOUNDS.getRecord, 3).
import * as Record_ from "@githost/rest/record";
import { READ_METER, depsOf, type RestCall } from "./rest-ops.ts";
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

export { getRecord };
