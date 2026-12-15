// Provenance's writes (docs/api/record.md, "Provenance"), as @githost/rest/provenance shapes them,
// on the caller's seal. The Repo object decides who may attach a session to which commits.
//
// Subrequests: the caller (CALLER_CALLS), then rest attachSessions' own (BOUNDS.attachSessions, 2).
import * as Provenance from "@githost/rest/provenance";
import { WRITE_METER, bodyOf, depsOf, type RestCall } from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** @route POST /api/v3/repos/:owner/:repo/provenance/sessions */
async function postSessions(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  const answer = await Provenance.attachSessions(
    deps,
    owner,
    name,
    await bodyOf(call.request),
  );
  return json(answer.body, answer.status);
}

export { postSessions };
