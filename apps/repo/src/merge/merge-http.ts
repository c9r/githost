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
import { MAX_TITLE } from "../issues/issues.ts";
import * as MergeArranged from "../merge-queue/merge-arranged.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import { actingOf, readerOf } from "../repo/acting.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { allows, can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchPath, matchRoute, requireAccepted } from "../route-guard.ts";
import * as MergeOps from "./merge-ops.ts";
import * as MergePath from "./merge-path.ts";
import { MERGE_ROUTES } from "./merge-routes.ts";
import type * as Merge from "./merge.ts";
import { updateBranch } from "./update-branch.ts";

const METHODS = ["merge", "squash", "rebase"] as const;

/** PUT /pulls/:n/auto-merge's body. */
function parseAutoMerge(body: unknown): Merge.AutoMergeEnable {
  const b = Parse.record(body);
  return {
    method: Parse.oneOf(METHODS, b["method"], "method"),
    commitTitle: Parse.within(
      Parse.optStr(b["commitTitle"], "commitTitle"),
      "commitTitle",
      MAX_TITLE,
    ),
    commitMessage: Parse.within(
      Parse.optStr(b["commitMessage"], "commitMessage"),
      "commitMessage",
      Parse.MAX_TEXT,
    ),
  };
}

/** PUT /pulls/:n/merge's body: the method defaults to a merge commit, as GitHub's. */
function parseMerge(body: unknown): Merge.Request {
  const b = Parse.record(body ?? {});
  const sha = Parse.optStr(b["sha"], "sha");
  if (sha !== undefined && !/^[0-9a-f]{40}$/.test(sha))
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "sha must be a 40-hex commit id",
    });
  return {
    method:
      b["method"] === undefined
        ? "merge"
        : Parse.oneOf(METHODS, b["method"], "method"),
    commitTitle: Parse.within(
      Parse.optStr(b["commitTitle"], "commitTitle"),
      "commitTitle",
      MAX_TITLE,
    ),
    commitMessage: Parse.within(
      Parse.optStr(b["commitMessage"], "commitMessage"),
      "commitMessage",
      Parse.MAX_TEXT,
    ),
    sha,
    bypass: Parse.optBool(b["bypass"], "bypass"),
  };
}

/** PUT /pulls/:n/update-branch's body: a merge unless it asks for a rebase, as GitHub's. */
function parseUpdateBranch(body: unknown): Merge.UpdateBranch {
  const b = Parse.record(body ?? {});
  return {
    method:
      b["method"] === undefined
        ? "merge"
        : Parse.oneOf(["merge", "rebase"] as const, b["method"], "method"),
    expected: Parse.optStr(b["expected"], "expected"),
  };
}

/** A merge's answer: 200 with what was done, or the refusal's status with its body. */
function mergeAnswer(out: Merge.Done | Merge.Refused): Response {
  if (out.ok) return json(out);
  const { ok: _ok, status, ...body } = out;
  return json(body, status);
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
  // bypass), so the base is read first.
  const pull = PullsSql.selectRow(access.context.sql, number);
  // Whether a pull exists is the repository's readers' to know: someone who can't read pulls here
  // gets can()'s refusal, never this 404 (main asked first).
  if (pull === undefined) await allows(access, "pulls:read");
  if (pull === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "pull request " + String(number) + " not found",
    });
  const ref = "refs/heads/" + pull.baseRef;
  switch (route.method + " " + route.path) {
    case "GET /pulls/:number(\\d+)/merge": {
      // As a merger would be judged: a listed bypasser's skips show as bypassed, not as blockers.
      const answer = await can(access, "pulls:read", { ref, merger: true });
      await MergeArranged.settlePull(access, MergeQueuePath.domainPath, number);
      return json(
        MergeOps.mergeBox(
          access,
          MergeOps.whoOf(readerOf(access, answer), answer),
          number,
        ),
      );
    }
    case "PUT /pulls/:number(\\d+)/merge": {
      const req = parseMerge(await readBody(request));
      const answer = await can(access, "pulls:merge", { ref });
      return mergeAnswer(
        await MergePath.merge(
          access,
          {
            acting: actingOf(access, answer),
            bypass: answer.bypass !== null,
            paths: answer.paths,
          },
          number,
          req,
        ),
      );
    }
    case "PUT /pulls/:number(\\d+)/update-branch":
      return json(
        await updateBranch(
          access,
          number,
          parseUpdateBranch(await readBody(request)),
        ),
      );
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
      // Not theirs to turn off: they must be able to merge into the base (can() refuses, 403).
      const mayMerge = !MergeOps.autoMergeIsTheirs(access, acting, number);
      if (mayMerge) await can(access, "pulls:merge", { ref });
      MergeOps.disableAutoMerge(access, acting, number, null, now, mayMerge);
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
