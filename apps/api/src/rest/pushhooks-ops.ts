// Push hooks' read (docs/using/hooks.md), as @githost/rest/pushhooks shapes it, on the caller's
// seal. The Repo object decides who may read (contents:read) and checks the page.
//
// Subrequests: the caller (CALLER_CALLS), then rest listPushHooks' own (BOUNDS.listPushHooks, 2).
import * as PushHooks from "@githost/rest/pushhooks";
import { depsOf, type RestCall } from "./rest-ops.ts";
import { json } from "./rest-http.ts";

/** @route GET /api/v3/repos/:owner/:repo/push-hooks */
async function getPushHooks(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call);
  const p = call.url.searchParams;
  const got = await PushHooks.listPushHooks(deps, owner, name, {
    perPage: p.get("per_page"),
    before: p.get("before"),
  });
  if (got.next === null) return json(got.body);
  const next = new URL(call.url.pathname + call.url.search, deps.origin);
  next.searchParams.set("per_page", String(got.next.perPage));
  next.searchParams.set("before", String(got.next.before));
  return json(got.body, 200, { link: `<${next.href}>; rel="next"` });
}

export { getPushHooks };
