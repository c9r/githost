// The pack aspect's routes in RepoDomain (ASPECT_ROUTES' `packs`), no subrequest each:
// - `POST /packs/jobs/:job_id`: a Container job's report (engine.ts's PackJobReport), from repo's
//   own githost-pack-jobs consumer under repo's service claim. Idempotent on the job's state: a
//   repeat or a late report answers the state it finds.
// - `GET /packs/reclaim`: reclaim's state (Packs.ReclaimState), for an administrator through api's
//   `reclaim-state` seal, made once auth has said they're a site administrator.
import type { PackJobReport } from "@githost/engine/contract";
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { opened } from "../git/git.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import { PACK_JOBS } from "./jobs.ts";
import { RECLAIM_STATE } from "./jobs-table.ts";
import { parseResult, recordReport } from "./jobs-ops.ts";
import * as ReclaimOps from "./reclaim-ops.ts";

const KINDS = ["repack", "scan", "rewrite"] as const;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

async function routePacks(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const [segment, rest] = nextPathSegment(routing.path);
  if (segment === "reclaim" && isPathEnd(rest)) {
    if (routing.request.method !== "GET")
      throw new HttpError({
        status: 405,
        type: "method",
        message: "Method not allowed",
      });
    requireService(opened(access), RECLAIM_STATE);
    const { context } = access;
    return Response.json(ReclaimOps.state(context.sql, context.entity.repoId));
  }
  const [jobId, end] = nextPathSegment(rest);
  if (segment !== "jobs" || jobId === undefined || !isPathEnd(end))
    return notFound();
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  requireService(opened(access), PACK_JOBS);
  const report = parseReport(await readJson(routing.request), jobId);
  if (report.repo !== storageKey(access.context.entity.repoId))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "The report names another repository",
    });
  const state = recordReport(access.context, jobId, report);
  if (state === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no job ${jobId} in this repository`,
    });
  return Response.json({ job_id: jobId, state });
}

/** The report, checked: it names this job, and its result is one a swap can read. */
function parseReport(v: unknown, jobId: string): PackJobReport {
  const bad = (message: string): never => {
    throw new HttpError({ status: 400, type: "contract", message });
  };
  if (typeof v !== "object" || v === null)
    return bad("The body must be an object");
  const get = (k: string): unknown => Reflect.get(v, k);
  const repo = get("repo");
  const kind = KINDS.find((k) => k === get("kind"));
  if (typeof repo !== "string") return bad("repo must be a string");
  if (get("job_id") !== jobId) return bad("job_id must be the path's");
  if (kind === undefined) return bad("kind must be repack, scan or rewrite");
  const result = parseResult(get("result"));
  if (result.ok && result.kind !== kind)
    return bad("the result's kind must be the job's");
  return { repo, job_id: jobId, kind, result };
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

export { routePacks };
