// The events an account's Tenant refused from its streams (repo's ingest), as a site administrator
// reads them and applies them again once a deploy has fixed what refused them:
// - `GET /api/v3/admin/accounts/:login/refused?after=&limit=` → {refused: [{stream, seq, type,
//   refused_at, why, event}], next}, oldest first, each event whole, with why it was refused or stays (null when kept before reasons were).
// - `POST /api/v3/admin/accounts/:login/refused/replay {stream: {kind, id}, seq}` → {applied, stream,
//   seq, why?}: applied, it's forgotten; refused again, it's kept and `why` says why.
// The login is a person or an organization: its Tenant is the one its repositories and agents live
// in. 404 for anyone not a site administrator.

import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import { idOf, siteAdminOr404 } from "./admin-account-backup.ts";
import type { AdminCall, AdminWho } from "./admin-ops.ts";

/** The Tenant's object on S(api, admin), acting for the administrator. */
async function tenantAccess(call: AdminCall, who: AdminWho) {
  return {
    TenantDomain: call.env.TenantDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "admin",
        acting: { kind: "for", id: who.caller.principal.id },
        rid: who.req.rid,
      },
      who.req.now,
    ),
  };
}

/** The account's own Tenant; an agent has none (it lives in its owner's). */
async function tenantOf(call: AdminCall, login: string) {
  if (login.includes("/"))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "An agent's events are its owner's Tenant's: name the person or organization",
    });
  return { tenantId: await idOf(call, login) };
}

/** @route GET /api/v3/admin/accounts/:login/refused */
async function getRefused(call: AdminCall, login: string): Promise<Response> {
  const who = await siteAdminOr404(call);
  const ref = await tenantOf(call, login);
  const url = new URL(call.request.url);
  const limit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  return Response.json(
    await TenantClient.refused(await tenantAccess(call, who), ref, {
      after: url.searchParams.get("after"),
      limit: Number.isSafeInteger(limit) ? limit : null,
    }),
  );
}

/** @route POST /api/v3/admin/accounts/:login/refused/replay */
async function postReplay(call: AdminCall, login: string): Promise<Response> {
  const who = await siteAdminOr404(call);
  let body: unknown;
  try {
    body = await call.request.json();
  } catch {
    body = null;
  }
  const ask = typeof body === "object" && body !== null ? body : {};
  const ref = await tenantOf(call, login);
  return Response.json(
    await TenantClient.replay(await tenantAccess(call, who), ref, {
      stream: Reflect.get(ask, "stream"),
      seq: Reflect.get(ask, "seq"),
    }),
  );
}

export { getRefused, postReplay };
