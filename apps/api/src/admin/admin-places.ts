// How much runs at once for one paying account, workflow jobs and agents' sessions apart (repo's
// Tenant, places aspect), as a site administrator reads and sets it:
// - `GET /api/v3/admin/accounts/:login/places` → {account, jobs, sessions}, each {places, taken,
//   waiting};
// - `PUT /api/v3/admin/accounts/:login/places {jobs?, sessions?}`: a whole number, or null for the
//   default; one left out stays as it is. Answers as GET. What runs goes on.
// 404 for anyone but a site administrator, as the plan's routes answer. An agent's work counts
// against its owner's account, so an agent has no places of its own (422).
//
// Subrequests: the caller's (≤ 2), auth's site-admin (1), the directory (1), the Tenant (1, or 2
// when both numbers are set).
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import { bodyOf, idOf, siteAdminOr404 } from "./admin-account-backup.ts";
import type { AdminCall } from "./admin-ops.ts";

type State = Awaited<ReturnType<typeof TenantClient.places>>;

/** The most places an account may be given (the Tenant's MAX_PLACES). */
const MAX_PLACES = 10_000;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

const answer = (account: string, state: State): Response =>
  Response.json({ account, jobs: state.job, sessions: state.session });

/** The account's Tenant, for the site administrator calling. */
async function tenantOf(call: AdminCall, login: string) {
  const { caller, req } = await siteAdminOr404(call);
  const tenantId = await idOf(call, login);
  if (isAgentId(tenantId))
    return invalid("an agent's work counts against its owner's account");
  return {
    ref: { tenantId },
    access: {
      TenantDomain: call.env.TenantDomain,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "repo",
          purpose: "places",
          acting: { kind: "for", id: caller.principal.id },
          rid: req.rid,
        },
        req.now,
      ),
    },
  };
}

/** @route GET /api/v3/admin/accounts/:login/places */
async function getAdminPlaces(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(call, login);
  return answer(login, await TenantClient.places(access, ref));
}

/** A number of places: undefined to leave it, null for the default. */
function numberOf(v: unknown, name: string): number | null | undefined {
  if (v === undefined || v === null) return v;
  return typeof v === "number" &&
    Number.isSafeInteger(v) &&
    v >= 0 &&
    v <= MAX_PLACES
    ? v
    : invalid(`${name} must be 0 to ${String(MAX_PLACES)}, or null`);
}

/** @route PUT /api/v3/admin/accounts/:login/places */
async function putAdminPlaces(
  call: AdminCall,
  login: string,
): Promise<Response> {
  const { access, ref } = await tenantOf(call, login);
  const body = await bodyOf(call.request);
  const jobs = numberOf(body["jobs"], "jobs");
  const sessions = numberOf(body["sessions"], "sessions");
  // Both checked before either is set. One after the other: the last answer has both.
  let state: State | undefined;
  if (jobs !== undefined)
    state = await TenantClient.setPlaces(access, ref, {
      kind: "job",
      places: jobs,
    });
  if (sessions !== undefined)
    state = await TenantClient.setPlaces(access, ref, {
      kind: "session",
      places: sessions,
    });
  return state === undefined
    ? invalid("give jobs, sessions or both")
    : answer(login, state);
}

export { getAdminPlaces, putAdminPlaces };
