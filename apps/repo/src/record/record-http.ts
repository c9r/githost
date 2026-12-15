// The record aspect's HTTP surface: can() once at the edge, then RecordOps' reads.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Record_ from "./record.ts";
import * as RecordOps from "./record-ops.ts";
import { RECORD_ROUTES } from "./record-routes.ts";

/** A project's path as the index keys it: no leading or trailing slash; "" the root. */
function projectParam(url: URL): string {
  return (url.searchParams.get("project") ?? "").replace(/^\/+|\/+$/g, "");
}

function parseFiles(url: URL): Record_.FilesQuery {
  const q = url.searchParams;
  const kind = q.get("kind") ?? "issue";
  if (kind !== "issue" && kind !== "decision")
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "kind: issue or decision",
    });
  const state = q.get("state");
  return {
    kind,
    project: projectParam(url),
    state: state === null || state === "" ? null : state,
    after: q.get("after") ?? "",
    limit: Math.min(
      Record_.PAGE_FILES,
      Math.max(1, Parse.queryInt(url, "per_page") ?? 30),
    ),
  };
}

async function routeRecord(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(RECORD_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  await can(access, "contents:read");
  switch (route.method + " " + route.path) {
    case "GET /record":
      return json(RecordOps.summary(access, projectParam(url)));
    case "GET /record/files":
      return json(RecordOps.files(access, parseFiles(url)));
    case "GET /record/board": {
      const due = url.searchParams.get("due");
      if (due !== null && due !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(due))
        throw new HttpError({
          status: 400,
          type: "validation",
          message: "due: a date, YYYY-MM-DD",
        });
      return json(
        RecordOps.board(
          access,
          projectParam(url),
          due === null || due === "" ? null : due,
          Date.now(),
        ),
      );
    }
    case "GET /record/similar":
      return json(
        RecordOps.similar(
          access,
          (url.searchParams.get("title") ?? "").slice(0, 256),
        ),
      );
    case "GET /record/file": {
      const path = url.searchParams.get("path");
      if (path === null || path === "")
        throw new HttpError({
          status: 400,
          type: "validation",
          message: "path: the file's path",
        });
      return json(RecordOps.conversation(access, path));
    }
  }
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such route",
  });
}

export { routeRecord };
