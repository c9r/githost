// The ci aspect's handlers: every route of CI_ROUTES, matched within its own table (as the pulls and
// merge handlers). can() once at the route; CiOps or CiSql does the rest over the aspect's rows.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody, writer } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { MAX_PAGE } from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import type * as Ci from "./ci.ts";
import * as CiOps from "./ci-ops.ts";
import { CI_ROUTES } from "./ci-routes.ts";
import * as CiSql from "./ci-sql.ts";

const STATUSES: readonly Ci.Status[] = [
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
];

const CONCLUSIONS: readonly Ci.Conclusion[] = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
];

const STATES: readonly Ci.StatusState[] = [
  "error",
  "failure",
  "pending",
  "success",
];

const optMillis = (v: unknown, field: string): number | undefined =>
  v === undefined
    ? undefined
    : typeof v === "number" && Number.isSafeInteger(v) && v >= 0
      ? v
      : Parse.contract(field + " must be a time in ms");

/** POST /ci/checks' and PATCH /ci/checks/:id's body. Unknown fields are ignored. */
function parseCheckWrite(body: unknown): Ci.CheckWrite {
  const b = Parse.record(body);
  const o = b["output"];
  const out = o === undefined ? undefined : Parse.record(o);
  return {
    name: Parse.optStr(b["name"], "name"),
    headOid: Parse.optStr(b["headOid"], "headOid"),
    status: Parse.optOneOf(STATUSES, b["status"], "status"),
    conclusion: Parse.optOneOf(CONCLUSIONS, b["conclusion"], "conclusion"),
    detailsUrl: Parse.optStr(b["detailsUrl"], "detailsUrl"),
    externalId: Parse.optStr(b["externalId"], "externalId"),
    startedAt: optMillis(b["startedAt"], "startedAt"),
    completedAt: optMillis(b["completedAt"], "completedAt"),
    output:
      out === undefined
        ? undefined
        : {
            title: Parse.optStr(out["title"], "output.title"),
            summary: Parse.optStr(out["summary"], "output.summary"),
            text: Parse.optStr(out["text"], "output.text"),
          },
  };
}

/** POST /ci/statuses/:oid's body. */
function parseStatusCreate(body: unknown): Ci.StatusCreate {
  const b = Parse.record(body);
  return {
    state: Parse.oneOf(STATES, b["state"], "state"),
    context: Parse.optStr(b["context"], "context"),
    description: Parse.optStr(b["description"], "description"),
    targetUrl: Parse.optStr(b["targetUrl"], "targetUrl"),
  };
}

const ORDERS: readonly ("name" | "state")[] = ["name", "state"];

/** A state-ordered page's cursor, `rank:name` as pageOf wrote it. */
function stateCursor(cursor: string): { rank: number; name: string } {
  const m = /^([0-2]):(.*)$/s.exec(cursor);
  if (m === null) return Parse.contract("cursor must be rank:name");
  return { rank: Number(m[1]), name: m[2] ?? "" };
}

/** GET /ci/states' `oids`: comma-separated commit ids, 1 to MAX_COMBINED, duplicates dropped. */
function parseOids(url: URL): Repo.Oid[] {
  const raw = url.searchParams.get("oids") ?? "";
  const oids = [...new Set(raw.split(",").filter((o) => o !== ""))];
  if (oids.length === 0 || oids.length > CiSql.MAX_COMBINED)
    return Parse.contract(
      "oids must name 1 to " + String(CiSql.MAX_COMBINED) + " commits",
    );
  return oids.map((o) => CiOps.oidOf(o, "oids"));
}

/** A page by name or context: the next starts after the last, when the page was full. */
function pageOf<T>(
  items: readonly T[],
  limit: number,
  key: (t: T) => string,
): Repo.Page<T> {
  const last = items.at(-1);
  return {
    items,
    next: items.length === limit && last !== undefined ? key(last) : null,
  };
}

async function routeCi(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(CI_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  const { sql, entity } = access.context;
  const repoId = entity.repoId;
  switch (route.method + " " + route.path) {
    case "POST /ci/checks": {
      const write = parseCheckWrite(await readBody(request));
      const acting = await writer(access, "checks:write");
      return json(CiOps.createCheck(access, acting, write, now), 201);
    }
    case "GET /ci/checks/:id(\\d+)": {
      await can(access, "checks:read");
      const id = Parse.numberParam(params, "id");
      const found = CiSql.selectCheck(sql, repoId, id);
      if (found === undefined)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "check run " + String(id) + " not found",
        });
      return json(found);
    }
    case "PATCH /ci/checks/:id(\\d+)": {
      const write = parseCheckWrite(await readBody(request));
      const acting = await writer(access, "checks:write");
      const id = Parse.numberParam(params, "id");
      return json(CiOps.updateCheck(access, acting, id, write, now));
    }
    case "GET /ci/commits/:oid/checks": {
      await can(access, "checks:read");
      const oid = CiOps.oidOf(Parse.param(params, "oid"), "sha");
      const limit = Parse.queryLimit(url, MAX_PAGE);
      const cursor = url.searchParams.get("cursor");
      if (Parse.queryOneOf(url, "order", ORDERS) === "state") {
        const items = CiSql.selectChecksByState(
          sql,
          repoId,
          oid,
          cursor === null ? null : stateCursor(cursor),
          limit,
        );
        return json(
          pageOf(
            items,
            limit,
            (c) =>
              String(CiSql.checkRank(c.status, c.conclusion)) + ":" + c.name,
          ),
        );
      }
      const items = CiSql.selectChecksAt(sql, repoId, oid, cursor ?? "", limit);
      return json(pageOf(items, limit, (c) => c.name));
    }
    case "GET /ci/states": {
      await can(access, "checks:read");
      return json(CiSql.commitStates(sql, parseOids(url)));
    }
    case "POST /ci/statuses/:oid": {
      const create = parseStatusCreate(await readBody(request));
      const acting = await writer(access, "checks:write");
      return json(
        CiOps.createStatus(
          access,
          acting,
          Parse.param(params, "oid"),
          create,
          now,
        ),
        201,
      );
    }
    case "GET /ci/commits/:oid/statuses": {
      await can(access, "checks:read");
      const oid = CiOps.oidOf(Parse.param(params, "oid"), "sha");
      const limit = Parse.queryLimit(url, MAX_PAGE);
      const items = CiSql.selectStatusesAt(
        sql,
        repoId,
        oid,
        url.searchParams.get("cursor") ?? "",
        limit,
      );
      return json(pageOf(items, limit, (s) => s.context));
    }
    case "GET /ci/commits/:oid/status": {
      await can(access, "checks:read");
      const oid = CiOps.oidOf(Parse.param(params, "oid"), "sha");
      return json(CiSql.combinedStatus(sql, repoId, oid));
    }
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeCi, parseCheckWrite, parseStatusCreate };
