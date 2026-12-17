// The instance's scheduled backup, for a site administrator (docs/selfhost/backup.md, "Scheduled
// backups"; lib's backup-run.ts):
//
//   GET  /api/admin/backup             → 200 {running, last, report}
//   POST /api/admin/backup[?force=1]   → 200 {started: true, sha} | {started: false, why}
//   GET  /api/admin/instance           → 200 {version, deployed_at, backup, backup_running, deploy}
//   POST /api/admin/instance/deploy    → 201 {version, outcome, why, at}
//
// The instance's two are its line on Home (program#393): what's deployed, the newest backup that
// verified, in counts, and the last deploy as the deploying tool (scripts/selfhost) recorded it at
// its end. Home reads it in one call, and a site administrator's deploy records itself the same way.
//
// The engine's BackupDomain holds both: the latest run, the report its Container sent (repositories by
// name, with their errors), and the start, which the hourly cron makes too. `force` passes over the
// schedule (a day after a success, 3 h after a failure), never over a run that's going, and a refusal
// says why in the cron's own words.
//
// The caller (a site administrator on their own full credential: 401, 403; the scheduled backup's seal
// never reaches here, since these aren't among its reads), auth's word that they are one, then the
// engine's EngineService /backup on S(api, backup) acting for them, a purpose api mints only here.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the engine (1).
import {
  BACKUP_PURPOSE,
  type BackupStarted,
  type BackupStatus,
  type InstanceDeploy,
  type InstanceStatus,
} from "@githost/lib/backup-run";
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { HttpError, fromHttpErrorResponse } from "@githost/lib/http-error";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/** S(api, backup) to the engine, acting for the administrator auth just confirmed. */
async function engineSeal(call: AdminCall): Promise<string> {
  const { caller, req } = await siteAdmin(call);
  return serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "engine",
      purpose: BACKUP_PURPOSE,
      acting: { kind: "for", id: caller.principal.id },
      rid: req.rid,
    },
    req.now,
  );
}

/** The engine's answer as JSON, or its error thrown as itself. */
async function engine<T>(
  call: AdminCall,
  method: "GET" | "POST",
  path: string,
  body?: string,
): Promise<T> {
  const token = await engineSeal(call);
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

const answer = (
  body: BackupStatus | BackupStarted | InstanceStatus | InstanceDeploy,
  status = 200,
): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** The most a deploy's record may be, as the engine takes it: a version and a sentence. */
const DEPLOY_MAX_BYTES = 4096;

/**
 * @route GET /api/admin/backup
 */
async function getBackup(call: AdminCall): Promise<Response> {
  return answer(await engine<BackupStatus>(call, "GET", "/backup"));
}

/**
 * @route POST /api/admin/backup
 */
async function postBackup(call: AdminCall): Promise<Response> {
  const force = new URL(call.request.url).searchParams.get("force");
  if (force !== null && force !== "1")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "force is 1, or absent",
    });
  return answer(
    await engine<BackupStarted>(
      call,
      "POST",
      force === "1" ? "/backup/run?force=1" : "/backup/run",
    ),
  );
}

/**
 * @route GET /api/admin/instance
 */
async function getInstance(call: AdminCall): Promise<Response> {
  return answer(await engine<InstanceStatus>(call, "GET", "/instance"));
}

/**
 * @route POST /api/admin/instance/deploy
 */
async function postDeploy(call: AdminCall): Promise<Response> {
  // Bounded before it's read: who's asking is known only at the engine's call.
  const length = call.request.headers.get("content-length");
  const stated = length === null || length === "" ? Number.NaN : Number(length);
  if (
    !Number.isSafeInteger(stated) ||
    stated < 0 ||
    stated > DEPLOY_MAX_BYTES
  ) {
    await call.request.body?.cancel();
    throw new HttpError({
      status: 413,
      type: "contract",
      message: `a deploy's record states its content-length, at most ${String(DEPLOY_MAX_BYTES)} bytes`,
    });
  }
  const body = await call.request.text();
  return answer(
    await engine<InstanceDeploy>(call, "POST", "/instance/deploy", body),
    201,
  );
}

export { getBackup, getInstance, postBackup, postDeploy };
