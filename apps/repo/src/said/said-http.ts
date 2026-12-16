// The said aspect's HTTP surface.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, noContent, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { allows, can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Said from "./said.ts";
import * as SaidOps from "./said-ops.ts";
import { SAID_ROUTES } from "./said-routes.ts";
import * as SaidSql from "./said-sql.ts";

const DEFAULT_LIMIT = 30;

function parseDef(body: unknown): Said.Def {
  const b = Parse.record(body);
  const issue = Parse.record(b["issue"]);
  return {
    homeId: Parse.id(b["homeId"], "homeId"),
    statusId: Parse.id(b["statusId"], "statusId"),
    at: Parse.id(b["at"], "at"),
    text: Parse.str(b["text"], "text"),
    issue:
      issue["path"] === undefined
        ? { number: Parse.id(issue["number"], "issue.number") }
        : { path: Parse.str(issue["path"], "issue.path") },
    assuming: Parse.strs(b["assuming"], "assuming"),
  };
}

function parseOf(url: URL): Said.Of {
  const q = url.searchParams;
  const number = q.get("number");
  const path = q.get("path");
  const agentId = q.get("agentId");
  const newest = q.get("newest") === "true";
  const issue = number !== null || path !== null;
  if ([issue, agentId !== null, newest].filter(Boolean).length > 1)
    Parse.contract("one of an issue (number, path), agentId and newest");
  if (number !== null)
    return {
      kind: "issue",
      number: Parse.id(Number(number), "number"),
      ...(path === null ? {} : { path }),
    };
  if (path !== null) return { kind: "issue", path };
  if (agentId !== null)
    return { kind: "agent", agentId: Parse.id(Number(agentId), "agentId") };
  return newest ? { kind: "newest" } : { kind: "all" };
}

const refOf = (params: Readonly<Record<string, string>>): Said.Ref => ({
  homeId: Parse.numberParam(params, "homeId"),
  statusId: Parse.numberParam(params, "statusId"),
});

function parseIssues(url: URL): {
  readonly numbers: readonly number[];
  readonly paths: readonly string[];
} {
  const q = url.searchParams;
  const numbers = q.getAll("number").map((n) => Parse.id(Number(n), "number"));
  const paths = q.getAll("path");
  const n = numbers.length + paths.length;
  if (n < 1 || n > Said.MAX_ISSUES)
    Parse.contract(
      "number and path: from 1 to " + String(Said.MAX_ISSUES) + " in all",
    );
  return { numbers, paths };
}

async function routeSaid(
  access: Repo.ContextAccess,
  { request, url }: Routing<Env>,
): Promise<Response> {
  const { route, params } = matchRoute(
    SAID_ROUTES,
    request.method,
    url.pathname,
  );
  const opened = openedOf(access);
  requireAccepted(route, opened);
  const now = Date.now();
  switch (route.method) {
    case "POST": {
      const def = parseDef(await readBody(request));
      return json(
        SaidOps.keep(access, await can(access, "issues:write"), def),
        201,
      );
    }
    case "GET": {
      if (route.path === "/statuses/issues") {
        const { numbers, paths } = parseIssues(url);
        await allows(access, "issues:read");
        // An issue file is a file: its title takes what reading it does.
        if (paths.length > 0) await allows(access, "contents:read");
        return json({ issues: SaidOps.issues(access, numbers, paths) });
      }
      await allows(access, "issues:read");
      if (params["statusId"] !== undefined)
        return json(SaidOps.get(access, refOf(params)));
      const before = url.searchParams.get("before");
      return json(
        SaidSql.list(access.context.sql, {
          of: parseOf(url),
          before: before === null ? null : Parse.id(Number(before), "before"),
          limit: Math.min(Parse.queryLimit(url, DEFAULT_LIMIT), Said.MAX_PAGE),
        }),
      );
    }
    case "PUT": {
      const b = Parse.record(await readBody(request));
      const at = b["at"] === null ? null : Parse.id(b["at"], "at");
      SaidOps.answered(
        access.context,
        refOf(params),
        {
          agentId: Parse.id(b["agentId"], "agentId"),
          n: Parse.id(b["n"], "n"),
        },
        at === null ? null : { at, path: null, byId: null },
        true,
      );
      return noContent();
    }
    case "DELETE": {
      const ref = refOf(params);
      // The agent's home, which judged the removal and empties its own after this.
      if (opened?.iss === "repo") {
        const q = url.searchParams;
        SaidSql.remove(
          access.context.sql,
          ref,
          Parse.id(Number(q.get("agentId")), "agentId"),
          { by: Parse.id(Number(q.get("by")), "by"), at: now },
        );
      } else await SaidOps.remove(access, ref, now);
      return noContent();
    }
    default:
      throw new HttpError({
        status: 405,
        type: "method",
        message: "Method not allowed",
      });
  }
}

export { routeSaid };
