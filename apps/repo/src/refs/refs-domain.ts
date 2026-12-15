// The refs aspect's routes.
// `GET /refs?prefix=&after=&limit=` and `GET /refs/counts` (contents:read): web's ref picker and the
// repository home's counts. Review refs (refs/reviews/*) are the server's and are listed like any.
//
// `GET /log`: the ref log, read two ways.
// - `?after=&limit=`, oldest first: acceptance's complete record (api's `acceptance` seal), or a reader
//   catching up.
// - `?before=&limit=`, newest first: the API's and web's history (`contents:read`, as the gateway's
//   `GET /log`).
import { HttpError } from "@githost/lib/http-error";
import type { OpenedClaims } from "@githost/lib/claims";
import { requireService } from "@githost/lib/claims";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_PAGE } from "../repo/repo.ts";
import type * as Refs from "./refs.ts";
import { LOG_LIMIT_DEFAULT, LOG_LIMIT_MAX } from "./refs.ts";
import * as RefsSql from "./refs-sql.ts";

const ACCEPTANCE = { iss: ["api"], purpose: "acceptance" } as const;

/** A non-negative integer query parameter, `fallback` when absent or empty; 400 otherwise. */
function intParam(
  url: URL,
  name: string,
  fallback: number | null,
): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: `${name} must be a non-negative integer`,
    });
  return n;
}

function logQuery(url: URL): Refs.LogQuery {
  const limit = intParam(url, "limit", LOG_LIMIT_DEFAULT) ?? LOG_LIMIT_DEFAULT;
  if (limit < 1 || limit > LOG_LIMIT_MAX)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: `limit must be 1 to ${String(LOG_LIMIT_MAX)}`,
    });
  const after = intParam(url, "after", null);
  return after !== null
    ? { after, limit }
    : { before: intParam(url, "before", null), limit };
}

/** `GET /log`. */
async function routeLog(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
  opened: OpenedClaims | undefined,
): Promise<Response> {
  if (!isPathEnd(routing.path))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  if (routing.request.method !== "GET")
    throw new HttpError({
      status: 405,
      type: "contract",
      message: "Method Not Allowed",
    });
  if (opened?.claims.kind === "service") requireService(opened, ACCEPTANCE);
  else await can(access, "contents:read");
  const q = logQuery(routing.url);
  const items = RefsSql.selectLog(access.context.sql, q);
  const last = items.at(-1);
  const page: Repo.Page<Repo.RefUpdate> = {
    items,
    next:
      items.length === q.limit && last !== undefined ? String(last.seq) : null,
  };
  return Response.json(page);
}

/** `/refs`, `/refs/counts`. */
async function routeRefs(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  if (routing.request.method !== "GET")
    throw new HttpError({
      status: 405,
      type: "contract",
      message: "Method Not Allowed",
    });
  const [segment, rest] = nextPathSegment(routing.path);
  if (segment === "counts" && isPathEnd(rest)) {
    await can(access, "contents:read");
    return Response.json(RefsSql.count(access.context.sql));
  }
  if (segment !== undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  await can(access, "contents:read");
  const url = routing.url;
  const limit = intParam(url, "limit", MAX_PAGE) ?? MAX_PAGE;
  if (limit < 1 || limit > MAX_PAGE)
    throw new HttpError({
      status: 400,
      type: "contract",
      message: `limit must be 1 to ${String(MAX_PAGE)}`,
    });
  const items = RefsSql.selectMany(access.context.sql, {
    prefix: url.searchParams.get("prefix") ?? "",
    after: url.searchParams.get("after") ?? "",
    limit,
  });
  const last = items.at(-1);
  const page: Repo.Page<Refs.Val> = {
    items,
    next: items.length === limit && last !== undefined ? last.name : null,
  };
  return Response.json(page);
}

export { routeLog, routeRefs };
