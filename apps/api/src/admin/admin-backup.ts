// The instance's scheduled backup, for a site administrator (docs/selfhost/backup.md, "Scheduled
// backups"; lib's backup-run.ts):
//
//   GET  /api/admin/backup             → 200 {running, last, report}
//   POST /api/admin/backup[?force=1]   → 200 {started: true, sha} | {started: false, why}
//   GET  /api/admin/instance           → 200 {version, deployed_at, backup, backup_running, deploy}
//
// The instance's line on Home (program#393): what's deployed, the newest backup that verified, in
// counts, and the last deploy: the newest deployment to the environment named for the instance's host
// in DEPLOYMENTS_REPO, as `pnpm selfhost` records each deploy (docs/api/deployments.md). Home reads it
// in one call.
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
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the engine (1); the instance's line
// adds the deployments' repository by name (1) and its newest deployment there (1), on the
// administrator's own seal, so a repository they can't read shows no deploy.
import {
  BACKUP_PURPOSE,
  type BackupStarted,
  type BackupStatus,
  type EngineInstance,
  type InstanceDeployment,
  type InstanceStatus,
} from "@githost/lib/backup-run";
import { repoByName, reads } from "@githost/directory/read";
import { listDeployments } from "@githost/repo/deployments-client";
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { HttpError, fromHttpErrorResponse } from "@githost/lib/http-error";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall, type AdminWho } from "./admin-ops.ts";

/** S(api, backup) to the engine, acting for the administrator auth confirmed. */
async function engineSeal(call: AdminCall, who?: AdminWho): Promise<string> {
  const { caller, req } = who ?? (await siteAdmin(call));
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
  who?: AdminWho,
): Promise<T> {
  const token = await engineSeal(call, who);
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
  body: BackupStatus | BackupStarted | InstanceStatus,
  status = 200,
): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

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
 * The instance's last deploy: the newest deployment to the environment named for its host in
 * DEPLOYMENTS_REPO, read on the administrator's own seal. Null where none is named, the repository
 * isn't there or isn't theirs to read, or nothing is deployed yet: the line shows no deploy then,
 * never an error. Two calls: the repository by name, its newest deployment.
 */
async function lastDeploy(
  call: AdminCall,
  who: AdminWho,
): Promise<InstanceDeployment | null> {
  const { env } = call;
  const [owner, name, ...rest] = (env.DEPLOYMENTS_REPO ?? "").split("/");
  const seal = who.caller.seal;
  if (
    owner === undefined ||
    owner === "" ||
    name === undefined ||
    name === "" ||
    rest.length > 0 ||
    seal === undefined
  )
    return null;
  const origin = new URL(env.PUBLIC_ORIGIN);
  const environment = origin.host;
  try {
    const d = await repoByName(reads(env.directory), owner, name);
    if (d === undefined) return null;
    const page = await listDeployments(
      { RepoDomain: env.RepoDomain, token: seal },
      d.id,
      { environment, limit: 1 },
    );
    const v = page.items[0];
    if (v === undefined) return null;
    return {
      sha: v.sha,
      ref: v.ref,
      state: v.state ?? null,
      description: v.statusDescription,
      environment: v.environment,
      created_at: v.createdAt,
      at: v.updatedAt,
      url:
        origin.origin +
        "/" +
        d.owner +
        "/" +
        d.name +
        "/deployments/activity_log?" +
        new URLSearchParams({ environments_filter: v.environment }).toString(),
    };
  } catch (e) {
    // The line is for reading at a glance: a deploy it can't read is none, and the log says why.
    console.error(
      "admin instance: the last deploy wasn't read: " +
        (e instanceof Error ? e.message : String(e)),
    );
    return null;
  }
}

/**
 * @route GET /api/admin/instance
 */
async function getInstance(call: AdminCall): Promise<Response> {
  const who = await siteAdmin(call);
  const [engineSide, deploy] = await Promise.all([
    engine<EngineInstance>(call, "GET", "/instance", undefined, who),
    lastDeploy(call, who),
  ]);
  // An engine on the release before this one still names its own record: this line's is the deployments'.
  return answer({
    version: engineSide.version,
    deployed_at: engineSide.deployed_at,
    backup: engineSide.backup,
    backup_running: engineSide.backup_running,
    deploy,
  });
}

export { getBackup, getInstance, postBackup };
