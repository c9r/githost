// The merge aspect's handlers: every route of MERGE_ROUTES, matched within its own table (as the
// pulls and issues handlers). can() once at the route; MergeOps decides the rest in one
// transaction.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import {
  json,
  noContent,
  openedOf,
  readBody,
  writer,
} from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { actingOf, readerOf } from "../repo/acting.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchPath, matchRoute, requireAccepted } from "../route-guard.ts";
import * as MergeOps from "./merge-ops.ts";
import { MERGE_ROUTES } from "./merge-routes.ts";
import type * as Merge from "./merge.ts";

const METHODS = ["merge", "squash", "rebase"] as const;

/** PUT /pulls/:n/auto-merge's body. */
function parseAutoMerge(body: unknown): Merge.AutoMergeEnable {
  const b = Parse.record(body);
  return {
    method: Parse.oneOf(METHODS, b["method"], "method"),
    commitTitle: Parse.optStr(b["commitTitle"], "commitTitle"),
    commitMessage: Parse.optStr(b["commitMessage"], "commitMessage"),
  };
}

/** Whether `path` is one of this table's, whatever the method (the Domain routes it here). */
function ownsMergePath(path: string): boolean {
  return MERGE_ROUTES.some((r) => matchPath(r.path, path) !== undefined);
}

async function routeMerge(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    MERGE_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  const number = Parse.numberParam(params, "number");
  // can() judges merging against the pull's base (its protection, the caller's ref scope and
  // bypass), so the base is read first: a pull that doesn't exist is a 404 either way.
  const pull = PullsSql.selectRow(access.context.sql, number);
  if (pull === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "pull request " + String(number) + " not found",
    });
  const ref = "refs/heads/" + pull.baseRef;
  switch (route.method + " " + route.path) {
    case "GET /pulls/:number(\\d+)/merge": {
      const answer = await can(access, "pulls:read", { ref });
      await MergeArranged.settlePull(access, MergeQueuePath.domainPath, number);
      return json(
        MergeOps.mergeBox(
          access,
          MergeOps.whoOf(readerOf(access, answer), answer),
          number,
        ),
      );
    }
    case "PUT /pulls/:number(\\d+)/auto-merge": {
      const enable = parseAutoMerge(await readBody(request));
      // Arming a merge is judged as merging: contents and pull requests write, in the base's ref
      // scope, so MergePath later merges as an enabler who could have merged.
      const acting = actingOf(
        access,
        await can(access, "pulls:merge", { ref }),
      );
      return json(
        MergeOps.enableAutoMerge(access, acting, number, enable, now),
      );
    }
    case "DELETE /pulls/:number(\\d+)/auto-merge": {
      const acting = await writer(access, "pulls:write");
      MergeOps.disableAutoMerge(access, acting, number, null, now);
      return noContent();
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

export { ownsMergePath, routeMerge, parseAutoMerge };
