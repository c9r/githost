// GET /api/v3/apps/:slug: the program a person acted through, as GitHub's app (githost#112). The
// object is the one `performed_via_github_app` carries on the acts made through a person's named
// token, so a client following the slug finds what the field names.
//
// It is never a directory of people's tokens (rev-auth): the slug carries the token's app id, random
// and shown only on those acts, so holding one means having read one of them. It answers anyone who
// holds the exact slug, as appSlug makes it, the name part included, so nothing matches by prefix
// or case. Any other slug gets the same 404, after the same one lookup when it parses.
//
// Subrequests, past the caller's (CALLER_CALLS): auth's app at the person's account, under
// S(api, apps) acting for no one (1), then the person's account from the directory (1).
import * as CredentialClient from "@githost/auth/credential-client";
import { accountsByIds, reads } from "@githost/directory/read";
import { appSlug, parseAppSlug } from "@githost/github-shapes/ids";
import { appShape } from "@githost/github-shapes/people";
import { HttpError } from "@githost/lib/http-error";
import { serviceClaim } from "../claims/service-claims.ts";
import { json } from "./rest-http.ts";
import { READ_METER, callerOf, originOf, type RestCall } from "./rest-ops.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** @route GET /api/v3/apps/:slug */
async function getApp(call: RestCall, slug: string): Promise<Response> {
  const caller = await callerOf(call, READ_METER);
  const ids = parseAppSlug(slug);
  if (ids === undefined) throw notFound();
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "auth",
      purpose: "apps",
      acting: { kind: "anonymous" },
      rid: caller.rid,
    },
    caller.now,
  );
  const app = await CredentialClient.getApp(
    { AccountDomain: call.env.AccountDomain, token },
    { accountId: ids.ownerId },
    ids.appId,
  ).catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  });
  if (app === undefined || appSlug(app.name, ids.ownerId, app.appId) !== slug)
    throw notFound();
  const owner = (
    await accountsByIds(reads(call.env.directory), [ids.ownerId])
  ).get(ids.ownerId);
  if (owner === undefined) throw notFound();
  return json(
    appShape(
      originOf(call.env, call.url),
      { id: app.appId, name: app.name, ownerId: ids.ownerId },
      owner,
    ),
  );
}

export { getApp };
