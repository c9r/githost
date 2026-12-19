// A site administrator's restore of the instance from a backup in its bucket (docs/selfhost/backup.md,
// "Restoring"; lib's restore-run.ts; githost#300):
//
//   GET  /api/admin/restore    → 200 {running, last, failed, wasPublic}
//   POST /api/admin/restore    {host?, dir?} → 200 {started: true, id} | {started: false, why}
//
// The engine's RestoreDomain holds the run and starts its Container, which writes as the administrator
// who started it (admin/instance-restore.ts). With no host, this instance's own backups; with no dir,
// the newest verified one. It refuses while a restore or a backup runs, and says why.
//
// The caller (a site administrator on their own full credential: 401, 403; the restore's own claim
// never reaches here, since these aren't among its requests), auth's word that they are one, then
// the engine's EngineService /restore on S(api, restore) acting for them, a purpose api mints only here.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the engine (1).
import {
  RESTORE_PURPOSE,
  type RestoreStarted,
  type RestoreStatus,
} from "@githost/lib/restore-run";
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { HttpError, fromHttpErrorResponse } from "@githost/lib/http-error";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** The most a start may be: a host and a folder. */
const START_MAX_BYTES = 1024;

/** The engine's answer as JSON, or its error thrown as itself. */
async function engine<T>(
  call: AdminCall,
  method: "GET" | "POST",
  body?: string,
): Promise<T> {
  const { caller, req } = await siteAdmin(call);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "engine",
      purpose: RESTORE_PURPOSE,
      acting: { kind: "for", id: caller.principal.id },
      rid: req.rid,
    },
    req.now,
  );
  const path =
    method === "GET"
      ? "/restore"
      : `/restore/start?login=${encodeURIComponent(caller.principal.login)}`;
  const res = await fetchDomain(
    call.env.EngineService,
    "https://engine.local" + path,
    {
      method,
      headers: {
        ...formatAuthorization(token),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return res.json<T>();
}

const answer = (body: RestoreStatus | RestoreStarted): Response =>
  Response.json(body, { headers: { "cache-control": "no-store" } });

/**
 * @route GET /api/admin/restore
 */
async function getRestore(call: AdminCall): Promise<Response> {
  return answer(await engine<RestoreStatus>(call, "GET"));
}

/**
 * @route POST /api/admin/restore
 */
async function postRestore(call: AdminCall): Promise<Response> {
  const length = call.request.headers.get("content-length");
  const stated = length === null || length === "" ? 0 : Number(length);
  if (!Number.isSafeInteger(stated) || stated < 0 || stated > START_MAX_BYTES) {
    await call.request.body?.cancel();
    throw new HttpError({
      status: 413,
      type: "contract",
      message: `a restore's start is at most ${String(START_MAX_BYTES)} bytes`,
    });
  }
  const body = await call.request.text();
  return answer(await engine<RestoreStarted>(call, "POST", body));
}

export { getRestore, postRestore };
