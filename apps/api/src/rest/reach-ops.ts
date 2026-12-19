// What a comment box shows about an agent before someone writes to it (docs/api/runners.md,
// "Reaching an agent"):
//
//   GET /api/v3/users/:agent/reach?repo=owner/name → {login, state, goal, owner, funder, manage},
//   or {login, state: "uncertain", owner} for someone outside
//
// The read is @githost/rest's (reach.ts), which web's comment box shares; here, its query and api's
// claims. Subrequests, fixed (routes.ts): the caller (CALLER_CALLS), then REACH_CALLS.
import { REACH_CALLS, agentReach } from "@githost/rest/reach";
import { signInRefusal } from "@githost/rest/names";
import { HttpError } from "@githost/lib/http-error";
import { serviceClaim } from "../claims/service-claims.ts";
import type { RestCall } from "./rest-ops.ts";
import { depsOf } from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** Its subrequests past the caller's. */
const BOUNDS = { getReach: REACH_CALLS } as const;

/** `?repo=owner/name`: the comment's repository, or 422. */
function repoParam(url: URL): { owner: string; name: string } {
  const full = url.searchParams.get("repo") ?? "";
  const slash = full.indexOf("/");
  if (
    slash <= 0 ||
    slash !== full.lastIndexOf("/") ||
    slash === full.length - 1
  )
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "repo is the owner/name the comment is in",
    });
  return { owner: full.slice(0, slash), name: full.slice(slash + 1) };
}

/** @route GET /api/v3/users/:agent/reach */
async function getReach(call: RestCall, agentLogin: string): Promise<Response> {
  const { env, request, url } = call;
  const here = repoParam(url);
  const deps = await depsOf(call);
  const seal = deps.auth.token;
  if (deps.viewer === undefined || seal === undefined)
    throw signInRefusal(deps);
  const rid = request.headers.get("cf-ray") ?? crypto.randomUUID();
  const claim = (callee: "auth" | "repo"): Promise<string> =>
    serviceClaim(
      env.SERVICE_KEYS,
      { callee, purpose: "reach", acting: { kind: "on", seal }, rid },
      Date.now(),
    );
  return json(
    await agentReach(
      deps,
      {
        auth: async () => ({
          AccountDomain: env.AccountDomain,
          token: await claim("auth"),
        }),
        tenant: async () => ({
          TenantDomain: env.TenantDomain,
          token: await claim("repo"),
        }),
      },
      here,
      agentLogin,
    ),
  );
}

export { BOUNDS, getReach };
