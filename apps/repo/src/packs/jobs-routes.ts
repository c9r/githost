// The pack aspect's routes in RepoDomain (ASPECT_ROUTES' `packs`), no subrequest each:
// - `POST /packs/jobs/:job_id`: a Container job's report (engine.ts's PackJobReport), from repo's
//   own githost-pack-jobs consumer under repo's service claim. Idempotent on the job's state: a
//   repeat or a late report answers the state it finds.
// - `GET /packs/reclaim`: reclaim's state (Packs.ReclaimState), for an administrator through api's
//   `reclaim-state` seal, made once auth has said they're a site administrator.
// - `POST /packs/reclaim`: reclaim due now, for an administrator through api's `reclaim-due` seal.
//   Nothing else changes: the scan it brings is the one a deletion would have.
// - `POST /packs/check` and `GET /packs/check/:id`: an administrator's connectivity check, started
//   and read through api's `check` seal (check-ops.ts).
import type { PackJobReport, RootsRead } from "@githost/engine/contract";
import { requireService } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { opened } from "../git/git.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import { PACK_JOBS } from "./jobs.ts";
import { CHECK, RECLAIM_DUE, RECLAIM_STATE } from "./jobs-table.ts";
import * as CheckOps from "./check-ops.ts";
import { parseResult, recordReport } from "./jobs-ops.ts";
import * as ReclaimOps from "./reclaim-ops.ts";

/**
 * Every kind of job a report may name, one entry per engine Job kind: the mapped type makes a new
 * kind a compile error here rather than a 400 at runtime (index's reports were refused so).
 */
const KIND: { readonly [K in PackJobReport["kind"]]: K } = {
  repack: "repack",
  scan: "scan",
  rewrite: "rewrite",
  index: "index",
  check: "check",
  reaches: "reaches",
  cover: "cover",
  mirror: "mirror",
};
const KINDS: readonly PackJobReport["kind"][] = Object.values(KIND);

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

async function routePacks(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const [segment, rest] = nextPathSegment(routing.path);
  if (segment === "reclaim" && isPathEnd(rest)) {
    const { context } = access;
    if (routing.request.method === "POST") {
      requireService(opened(access), RECLAIM_DUE);
      const now = Date.now();
      context.storage.transactionSync(() => {
        ReclaimOps.markReclaim(context.sql, now);
      });
      return Response.json(
        ReclaimOps.state(context.sql, context.entity.repoId),
        { status: 202 },
      );
    }
    if (routing.request.method !== "GET")
      throw new HttpError({
        status: 405,
        type: "method",
        message: "Method not allowed",
      });
    requireService(opened(access), RECLAIM_STATE);
    return Response.json(ReclaimOps.state(context.sql, context.entity.repoId));
  }
  if (segment === "check") return routeCheck(access, routing, rest);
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
  if (kind === undefined) return bad(`kind must be one of ${KINDS.join(", ")}`);
  const result = parseResult(get("result"));
  if (result.ok && result.kind !== kind)
    return bad("the result's kind must be the job's");
  const roots = rootsReadOf(get("roots"));
  return {
    repo,
    job_id: jobId,
    kind,
    ...(roots === undefined ? {} : { roots }),
    result,
  };
}

/** A report's `roots` (engine.ts RootsRead), or undefined when it has none or not one. */
function rootsReadOf(v: unknown): RootsRead | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const key: unknown = Reflect.get(v, "key");
  const count: unknown = Reflect.get(v, "count");
  const digest: unknown = Reflect.get(v, "digest");
  return typeof key === "string" &&
    (count === null ||
      (typeof count === "number" && Number.isSafeInteger(count))) &&
    typeof digest === "string"
    ? { key, count, digest }
    : undefined;
}

/** `POST /packs/check` (start) and `GET /packs/check/:id` (read), under api's `check` seal. */
function routeCheck(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
  rest: string,
): Response {
  const method = routing.request.method;
  const [id, end] = nextPathSegment(rest);
  const start = id === undefined;
  if (!start && !isPathEnd(end)) return notFound();
  if (method !== (start ? "POST" : "GET"))
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  requireService(opened(access), CHECK);
  const { context } = access;
  if (start) {
    const started = CheckOps.request(context);
    return Response.json(started, { status: started.id === null ? 200 : 202 });
  }
  const state = CheckOps.state(context.sql, id);
  if (state === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no check ${id} in this repository`,
    });
  return Response.json(state, { status: "running" in state ? 202 : 200 });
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
