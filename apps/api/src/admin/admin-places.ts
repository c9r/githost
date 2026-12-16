// How much runs at once for one paying account, workflow jobs, agents' sessions and agents'
// containers apart (repo's Tenant, places aspect), as a site administrator reads and sets it:
// - `GET /api/v3/admin/accounts/:login/places` → {account, jobs, sessions, containers}, each
//   {places, taken, waiting, hours, used_hours}: hours a day (UTC), null for none, and those used
//   today;
// - `PUT /api/v3/admin/accounts/:login/places {jobs?, sessions?, containers?, container_hours?}`: a
//   whole number, or null for the default; one left out stays as it is. Answers as GET. What runs goes
//   on, except that containers past a day's hours lowered under what's used are asked to stop.
// 404 for anyone but a site administrator, as the plan's routes answer. An agent's work counts
// against its owner's account, so an agent has no places of its own (422).
//
// Subrequests: the caller's (≤ 2), auth's site-admin (1), the directory (1), the Tenant (1 for each
// kind given, ≤ 3).
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as TenantClient from "@githost/repo/tenant";
import { serviceClaim } from "../claims/service-claims.ts";
import { bodyOf, idOf, siteAdminOr404 } from "./admin-account-backup.ts";
import type { AdminCall } from "./admin-ops.ts";

type State = Awaited<ReturnType<typeof TenantClient.places>>;

/** The most places an account may be given (the Tenant's MAX_PLACES). */
const MAX_PLACES = 10_000;
/** The most hours a day (the Tenant's MAX_HOURS). */
const MAX_HOURS = 24_000;

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "invalid", message });
};

/** A kind as GitHub-style JSON: its hours used today rounded to tenths. */
const kindOf = ({ usedMs, ...kind }: State["job"]) => ({
  ...kind,
  used_hours: Math.round(usedMs / 360_000) / 10,
});

const answer = (account: string, state: State): Response =>
  Response.json({
    account,
    jobs: kindOf(state.job),
    sessions: kindOf(state.session),
    containers: kindOf(state.container),
  });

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

/** A number: undefined to leave it, null for the default. */
function numberOf(
  v: unknown,
  name: string,
  most = MAX_PLACES,
): number | null | undefined {
  if (v === undefined || v === null) return v;
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= most
    ? v
    : invalid(`${name} must be 0 to ${String(most)}, or null`);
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
  const containers = numberOf(body["containers"], "containers");
  const containerHours = numberOf(
    body["container_hours"],
    "container_hours",
    MAX_HOURS,
  );
  // All checked before any is set. One after the other: the last answer has them all.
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
  if (containers !== undefined || containerHours !== undefined)
    state = await TenantClient.setPlaces(access, ref, {
      kind: "container",
      places: containers,
      hours: containerHours,
    });
  return state === undefined
    ? invalid("give jobs, sessions, containers or container_hours")
    : answer(login, state);
}

export { getAdminPlaces, putAdminPlaces };
