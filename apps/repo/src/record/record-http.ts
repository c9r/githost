// The record aspect's HTTP surface: can() once at the edge, then RecordOps' reads.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Record_ from "./record.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordProjects from "./record-projects.ts";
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

function invalidProject(message: string): HttpError {
  return new HttpError({ status: 422, type: "validation", message });
}

/** POST /record/projects's body: `name` (≤200, trimmed) and `parent` (a folder's path, or the root). */
function parseNewProject(body: unknown): Record_.NewProject {
  const b = Parse.record(body);
  const name = b["name"];
  const raw = b["parent"] ?? "";
  if (typeof name !== "string" || name.trim() === "" || name.length > 200)
    throw invalidProject(
      "name must be a project's name, at most 200 characters",
    );
  if (typeof raw !== "string" || raw.length > 1024)
    throw invalidProject("parent must be a folder's path");
  const parent = raw.replace(/^\/+|\/+$/g, "");
  if (
    parent !== "" &&
    parent.split("/").some((x) => x === "" || x.startsWith("."))
  )
    throw invalidProject(
      "parent must be a folder's path from the root, such as projects, without . or .. segments or dot-folders",
    );
  return { name: name.trim(), parent };
}

async function routeRecord(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(RECORD_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  if (route.method === "POST") {
    // Making a project is a push: can()'s contents:write on the default branch, before the body.
    const answer = await can(access, "contents:write", {
      ref: "refs/heads/" + access.context.entity.defaultBranch,
    });
    const req = parseNewProject(await readBody(request));
    return json(await RecordProjects.createProject(access, answer, req), 201);
  }
  const allowed = await can(access, "contents:read");
  switch (route.method + " " + route.path) {
    case "GET /record":
      return json(
        RecordOps.summary(access, projectParam(url), {
          owner: allowed.role === "admin",
          accountId: allowed.subject.accountId,
          login: allowed.subject.login,
        }),
      );
    case "GET /record/files":
      return json(RecordOps.files(access, parseFiles(url)));
    case "GET /record/projects": {
      const q = url.searchParams;
      return json(
        RecordOps.projects(
          access,
          (q.get("under") ?? "").replace(/^\/+|\/+$/g, ""),
          q.get("after"),
        ),
      );
    }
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
