// The merge queue's handlers: every route of MERGE_QUEUE_ROUTES, matched within its own table.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, noContent, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergePath from "../merge/merge-path.ts";
import * as MergeReviewers from "../merge/merge-reviewers.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { actingOf } from "../repo/acting.ts";
import { allows, can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchPath, matchRoute, requireAccepted } from "../route-guard.ts";
import * as MergeArranged from "./merge-arranged.ts";
import * as MergeQueueOps from "./merge-queue-ops.ts";
import * as Path from "./merge-queue-path.ts";
import { MERGE_QUEUE_ROUTES } from "./merge-queue-routes.ts";
import type * as MergeQueue from "./merge-queue.ts";

const OID = /^[0-9a-f]{40}$/;

/** PUT /pulls/:n/queue's body (it may be empty). */
function parseEnqueue(body: unknown): MergeQueue.Enqueue {
  if (body === null || body === undefined) return {};
  const b = Parse.record(body);
  const head = Parse.optStr(b["expectedHead"], "expectedHead");
  if (head !== undefined && !OID.test(head))
    return Parse.contract("expectedHead must be a full object id");
  return { expectedHead: head, jump: Parse.optBool(b["jump"], "jump") };
}

/** Whether `path` is one of this table's, whatever the method (the Domain routes it here). */
function ownsMergeQueuePath(path: string): boolean {
  return MERGE_QUEUE_ROUTES.some((r) => matchPath(r.path, path) !== undefined);
}

function notFound(message: string): never {
  throw new HttpError({ status: 404, type: "not-found", message });
}

async function routeMergeQueue(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    MERGE_QUEUE_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { sql } = access.context;
  const now = Date.now();
  if (route.path === "/merge-queue") {
    await allows(access, "pulls:read");
    const branch = url.searchParams.get("branch");
    if (branch === null || branch === "")
      return Parse.contract("branch is required");
    await MergeArranged.settleQueue(access, Path.domainPath, branch);
    return json(MergeQueueOps.readQueue(access, branch));
  }
  const number = Parse.numberParam(params, "number");
  const pull =
    PullsSql.selectRow(sql, number) ??
    notFound("pull request " + String(number) + " not found");
  const ref = "refs/heads/" + pull.baseRef;
  switch (route.method + " " + route.path) {
    case "PUT /pulls/:number(\\d+)/queue": {
      const ask = parseEnqueue(await readBody(request));
      // Entering the queue is merging, later: judged on the base as pulls:merge.
      const answer = await can(access, "pulls:merge", { ref });
      const id = answer.subject.accountId;
      if (id === null) return notFound("an account enters the queue");
      // An entry a stopped agent made isn't there to answer with: the caller makes their own.
      await MergeArranged.settle(access, Path.domainPath, number);
      // A path-limited caller queues only what their grants cover, as a merge checks them.
      const paths = await MergePath.queuePathsRefusal(
        access,
        answer.paths,
        number,
      );
      if (paths !== null)
        throw new HttpError({
          status: paths.status,
          type: paths.status === 403 ? "forbidden" : "unavailable",
          message: paths.message,
        });
      const reviewers = await MergeReviewers.reviewersToMerge(access, number);
      return json(
        MergeQueueOps.enqueue(
          access,
          Path.domainPath,
          {
            acting: actingOf(access, answer),
            bypass: answer.bypass !== null,
            reviewers,
          },
          number,
          ask,
          now,
        ),
      );
    }
    case "DELETE /pulls/:number(\\d+)/queue": {
      const answer = await can(access, "pulls:write");
      const id = answer.subject.accountId;
      if (id === null) return notFound("an account leaves the queue");
      const entry = MergeQueueOps.entryVal(access, number);
      if (entry === null) return noContent();
      const author = IssuesSql.selectRow(sql, number)?.authorId;
      // Its enqueuer or author takes it out; anyone else must be able to merge into the base.
      if (entry.enqueuer.accountId !== id && author !== id)
        await can(access, "pulls:merge", { ref });
      MergeQueueOps.remove(
        access,
        Path.domainPath,
        number,
        {
          code: "MANUAL",
          detail: null,
          by: actingOf(access, answer),
        },
        now,
      );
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

export { ownsMergeQueuePath, routeMergeQueue, parseEnqueue };
