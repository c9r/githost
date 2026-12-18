// The caller's own agents at main's /user/agents (@githost/rest/agents; docs/api/agents.md):
// - `GET /user/agents`: a person's agents, with what each reaches and when it last acted; an
//   agent's, those it made. Link-paged by name. With `?sort=tree|changed` (and `below=`,
//   `ready_for_you=true`), the listing rows (MECHANISMS.md §1): state, stop, run, spend, status.
// - `DELETE /user/agents/:login`: revoke one of a person's agents (and those it made). 204.
// - `PATCH /user/agents/:login {rate_limit}`: cap one's core and graphql rate limits; `{runs_on}`: where
//   it runs (its owner's computer, githost's cloud, or the computer overflowing to the cloud).
// - `POST /user/agents/:login/restore`: restore one, with the new token auth issued it.
// `:login` is the agent's name or `owner/name` (one segment, `owner%2Fname`). The owner's Account
// decides who may. Subrequests: the caller (CALLER_CALLS), then rest's (its BOUNDS, 3).
import * as Agents from "@githost/rest/agents";
import { HttpError } from "@githost/lib/http-error";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";

/** @route GET /api/v3/user/agents */
async function getAgents(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const ask = Agents.listingAskOf(call.url.searchParams);
  const page =
    ask === null
      ? await Agents.listOwnAgents(deps, pageQueryOf(call.url))
      : await Agents.listOwnListing(deps, ask, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route DELETE /api/v3/user/agents/:login */
async function deleteAgent(call: RestCall, login: string): Promise<Response> {
  await Agents.revokeOwnAgent(await depsOf(call, WRITE_METER), login);
  return new Response(null, { status: 204 });
}

/** @route PATCH /api/v3/user/agents/:login {rate_limit} | {runs_on} */
async function patchAgent(call: RestCall, login: string): Promise<Response> {
  const body = await bodyOf(call.request);
  if ("runs_on" in body) {
    if ("rate_limit" in body)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "rate_limit and runs_on are set one at a time",
      });
    return json(
      await Agents.placeOwnAgent(
        await depsOf(call, WRITE_METER),
        login,
        body["runs_on"],
      ),
    );
  }
  return json(
    await Agents.capOwnAgent(
      await depsOf(call, WRITE_METER),
      login,
      body["rate_limit"],
    ),
  );
}

/** @route POST /api/v3/user/agents/:login/restore */
async function postRestore(call: RestCall, login: string): Promise<Response> {
  return json(
    await Agents.restoreOwnAgent(await depsOf(call, WRITE_METER), login),
  );
}

export { deleteAgent, getAgents, patchAgent, postRestore };
