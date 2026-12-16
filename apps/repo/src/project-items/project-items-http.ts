// The project-items aspect's routes (project-items-routes.ts): a Project joining and leaving.
import type { OpenedClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as IssuesTypes from "../issues/issues-types.ts";
import * as RecordNumbers from "../record/record-numbers.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { PROJECT_ITEMS_ROUTES } from "./project-items-routes.ts";
import * as ProjectItemsSql from "./project-items-sql.ts";

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json" },
  });

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function openedOf(access: Repo.ContextAccess): OpenedClaims | undefined {
  const { claims, iss } = access;
  return claims === undefined || iss === undefined
    ? undefined
    : { claims, iss };
}

function idParam(
  params: Readonly<Record<string, string>>,
  name: string,
): number {
  const n = Number(params[name]);
  return Number.isSafeInteger(n) && n > 0
    ? n
    : contract(name + " is not an id");
}

/** POST's body: the Project and the item it is there. */
async function membershipOf(
  request: Request,
): Promise<ProjectItemsSql.Membership> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return contract("Body is not JSON");
  }
  if (typeof body !== "object" || body === null)
    return contract("Body is not an object");
  const projectId = "projectId" in body ? body.projectId : undefined;
  const itemId = "itemId" in body ? body.itemId : undefined;
  if (
    typeof projectId !== "number" ||
    !Number.isSafeInteger(projectId) ||
    projectId <= 0 ||
    typeof itemId !== "number" ||
    !Number.isSafeInteger(itemId) ||
    itemId <= 0
  )
    return contract("projectId and itemId are ids");
  return { projectId, itemId };
}

async function routeProjectItems(
  access: Repo.ContextAccess,
  { request, url }: Routing<Env>,
): Promise<Response> {
  const { route, params } = matchRoute(
    PROJECT_ITEMS_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { sql, storage } = access.context;
  const number = idParam(params, "number");
  const now = Date.now();
  switch (route.method + " " + route.path) {
    case "POST /project-items/:number(\\d+)": {
      const m = await membershipOf(request);
      // Until the cutover turns issue files into issues, a file is no item (product-head's wording).
      if (RecordNumbers.fileAt(sql, number) !== undefined)
        throw new HttpError({
          status: 422,
          type: "validation",
          message:
            "issue files can't be Project items; it becomes an issue at the cutover",
        });
      await can(
        access,
        IssuesSql.selectRow(sql, number)?.isPull === 1
          ? "pulls:read"
          : "issues:read",
      );
      await IssuesTypes.freshTypes(access, now);
      return json(
        storage.transactionSync(() => {
          const issue = IssuesOps.mustIssue(access, number);
          ProjectItemsSql.join(sql, number, m, now);
          return issue;
        }),
      );
    }
    case "DELETE /project-items/:number(\\d+)/:projectId(\\d+)":
      storage.transactionSync(() => {
        ProjectItemsSql.leave(sql, number, idParam(params, "projectId"));
      });
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeProjectItems };
