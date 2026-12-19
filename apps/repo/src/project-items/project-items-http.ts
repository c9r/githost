// The project-items aspect's routes (project-items-routes.ts): a Project joining and leaving.
import type { OpenedClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as IssuesTypes from "../issues/issues-types.ts";
import * as Projects from "../projects/projects.ts";
import * as RecordNumbers from "../record/record-numbers.ts";
import { can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { PROJECT_ITEMS_ROUTES } from "./project-items-routes.ts";
import * as ProjectItemsGate from "./project-items-gate.ts";
import * as ProjectItemsOps from "./project-items-ops.ts";
import * as ProjectItemsClient from "./project-items-client.ts";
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

/** The request's JSON object, or a contract error. */
async function bodyOf(request: Request): Promise<object> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return contract("Body is not JSON");
  }
  if (typeof body !== "object" || body === null)
    return contract("Body is not an object");
  return body;
}

/** A folder as a Project links it: `projects/hooks`, no slash at either end, no `.` or `..`. */
function folderPath(body: object): string {
  const raw = "path" in body ? body.path : undefined;
  if (typeof raw !== "string") return contract("path is a folder");
  const path = raw.replace(/^\/+|\/+$/g, "");
  const parts = path.split("/");
  if (
    path === "" ||
    path.length > 1024 ||
    parts.some((x) => x === "" || x === "." || x === "..")
  )
    return contract("path is a folder, as `projects/hooks`");
  return path;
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

/** POST /project-items/batch's body. */
async function batchOf(request: Request): Promise<Projects.BatchJoin> {
  const body = await bodyOf(request);
  const projectId = "projectId" in body ? body.projectId : undefined;
  const items = "items" in body ? body.items : undefined;
  const isId = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  if (!isId(projectId)) return contract("projectId is an id");
  if (
    !Array.isArray(items) ||
    items.length === 0 ||
    items.length > Projects.MAX_BATCH_ADD
  )
    return contract(
      "items is a list of 1 to " + String(Projects.MAX_BATCH_ADD),
    );
  return {
    projectId,
    items: items.map((x: unknown) => {
      if (typeof x !== "object" || x === null)
        return contract("each item is an object");
      const number = "number" in x ? x.number : undefined;
      const itemId = "itemId" in x ? x.itemId : undefined;
      const status = "status" in x ? x.status : undefined;
      if (!isId(number) || !isId(itemId))
        return contract("each item's number and itemId are ids");
      if (status === null || status === undefined)
        return { number, itemId, status: null };
      if (
        typeof status !== "object" ||
        !("optionId" in status) ||
        !("name" in status) ||
        typeof status.optionId !== "string" ||
        typeof status.name !== "string"
      )
        return contract("status is {optionId, name} or null");
      return {
        number,
        itemId,
        status: { optionId: status.optionId, name: status.name },
      };
    }),
  };
}

/** PUT's body: the item and its Status. */
async function statusOf(request: Request): Promise<{
  readonly itemId: number;
  readonly status: ProjectItemsSql.ItemStatus;
}> {
  return itemStatusOf(await bodyOf(request));
}

function itemStatusOf(body: object): {
  readonly itemId: number;
  readonly status: ProjectItemsSql.ItemStatus;
} {
  const itemId = "itemId" in body ? body.itemId : undefined;
  const status = "status" in body ? body.status : undefined;
  if (
    typeof itemId !== "number" ||
    !Number.isSafeInteger(itemId) ||
    itemId <= 0
  )
    return contract("itemId is an id");
  if (status === null) return { itemId, status: null };
  if (typeof status !== "object")
    return contract("status is an object or null");
  const optionId = "optionId" in status ? status.optionId : undefined;
  const name = "name" in status ? status.name : undefined;
  if (typeof optionId !== "string" || typeof name !== "string")
    return contract("status has optionId and name");
  return { itemId, status: { optionId, name } };
}

/** A restored Project's items here, its folder, and whether it auto-adds from here. */
async function restoredOf(request: Request): Promise<{
  readonly items: readonly {
    readonly number: number;
    readonly itemId: number;
    readonly status: ProjectItemsSql.ItemStatus;
  }[];
  readonly folder: string | null;
  readonly autoAdd: boolean;
}> {
  const body = await bodyOf(request);
  const items: unknown = "items" in body ? body.items : undefined;
  const folder = "folder" in body ? body.folder : undefined;
  const autoAdd = "autoAdd" in body ? body.autoAdd : undefined;
  if (!Array.isArray(items)) return contract("items is a list");
  if (typeof autoAdd !== "boolean") return contract("autoAdd is true or false");
  return {
    items: items.map((i: unknown) => {
      if (typeof i !== "object" || i === null || !("number" in i))
        return contract("an item has number, itemId and status");
      const { number } = i;
      if (
        typeof number !== "number" ||
        !Number.isSafeInteger(number) ||
        number <= 0
      )
        return contract("number is an issue's");
      return { number, ...itemStatusOf(i) };
    }),
    folder: folder === null ? null : folderPath({ path: folder }),
    autoAdd,
  };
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
  const number = (): number => idParam(params, "number");
  const now = Date.now();
  switch (route.method + " " + route.path) {
    case "POST /project-items/:number(\\d+)": {
      const m = await membershipOf(request);
      // An issue file isn't an item until it's imported as an issue: its front matter and an item's
      // Status would disagree (projects-ux's wording, product-head agreed).
      const file = RecordNumbers.fileAt(sql, number());
      if (file !== undefined)
        throw new HttpError({
          status: 422,
          type: "validation",
          message:
            file.path +
            " is an issue file that isn't imported yet; once it is, add it as an issue",
        });
      const answer = await can(
        access,
        IssuesSql.selectRow(sql, number())?.isPull === 1
          ? "pulls:read"
          : "issues:read",
      );
      // Added to a folder's Project: judged on its folder (the path rule).
      ProjectItemsGate.mayMoveItem(sql, answer.paths, m.projectId);
      await IssuesTypes.freshTypes(access, now);
      return json(
        storage.transactionSync((): Projects.JoinAnswer => {
          const issue = IssuesOps.mustIssue(access, number());
          ProjectItemsSql.join(sql, number(), m, now);
          return {
            issue,
            extras: ProjectItemsOps.extrasOf(
              sql,
              access.context.entity.repoId,
              issue,
            ),
          };
        }),
      );
    }
    case "GET /project-items/projects": {
      await can(access, "issues:read");
      const numbers = (url.searchParams.get("numbers") ?? "")
        .split(",")
        .filter((n) => n !== "")
        .map(Number);
      if (
        numbers.length > ProjectItemsClient.PROJECTS_OF_MAX ||
        !numbers.every((n) => Number.isSafeInteger(n) && n > 0)
      )
        contract(
          "numbers must be at most " +
            String(ProjectItemsClient.PROJECTS_OF_MAX) +
            " issue numbers, comma-separated",
        );
      return json({ projects: ProjectItemsSql.projectsOf(sql, numbers) });
    }
    case "POST /project-items/batch": {
      const b = await batchOf(request);
      // Each kind is asked once, and only when the batch holds one. Refused, its numbers are unread;
      // granted, the path rule judges the Project's folder, and refuses the whole batch.
      const asked = new Map<"issues:read" | "pulls:read", Promise<boolean>>();
      const may = (action: "issues:read" | "pulls:read"): Promise<boolean> => {
        let p = asked.get(action);
        if (p === undefined) {
          p = can(access, action).then(
            (answer) => {
              ProjectItemsGate.mayMoveItem(sql, answer.paths, b.projectId);
              return true;
            },
            (e: unknown) => {
              if (
                e instanceof HttpError &&
                (e.status === 403 || e.status === 404)
              )
                return false;
              throw e;
            },
          );
          asked.set(action, p);
        }
        return p;
      };
      const readable: Projects.BatchJoin["items"][number][] = [];
      const unreadable: number[] = [];
      for (const x of b.items) {
        const row = IssuesSql.selectRow(sql, x.number);
        if (
          row === undefined ||
          RecordNumbers.fileAt(sql, x.number) !== undefined ||
          !(await may(row.isPull === 1 ? "pulls:read" : "issues:read"))
        )
          unreadable.push(x.number);
        else readable.push(x);
      }
      if (readable.length > 0) await IssuesTypes.freshTypes(access, now);
      return json(
        storage.transactionSync((): Projects.BatchJoinAnswer => {
          const joined = readable.flatMap((x) => {
            // Deleted between the read and here: unread, as one that isn't there.
            if (IssuesSql.selectRow(sql, x.number) === undefined) {
              unreadable.push(x.number);
              return [];
            }
            const issue = IssuesOps.mustIssue(access, x.number);
            const m = { projectId: b.projectId, itemId: x.itemId };
            ProjectItemsSql.join(sql, x.number, m, now);
            ProjectItemsSql.rejoin(sql, x.number, { ...m, status: x.status });
            return [
              {
                itemId: x.itemId,
                issue,
                extras: ProjectItemsOps.extrasOf(
                  sql,
                  access.context.entity.repoId,
                  issue,
                ),
              },
            ];
          });
          return { joined, unreadable };
        }),
      );
    }
    case "GET /project-items/:number(\\d+)": {
      await can(
        access,
        IssuesSql.selectRow(sql, number())?.isPull === 1
          ? "pulls:read"
          : "issues:read",
      );
      IssuesOps.mustIssue(access, number());
      const first = Number(url.searchParams.get("first") ?? "100");
      const after = Number(url.searchParams.get("after") ?? "0");
      if (!Number.isSafeInteger(first) || first < 1 || first > 100)
        contract("first must be between 1 and 100");
      if (!Number.isSafeInteger(after) || after < 0)
        contract("after must be a Project id");
      return json(ProjectItemsSql.memberships(sql, number(), { first, after }));
    }
    case "PUT /project-items/restored/:projectId(\\d+)": {
      const told = await restoredOf(request);
      storage.transactionSync(() => {
        ProjectItemsSql.restore(
          sql,
          idParam(params, "projectId"),
          told.items,
          told.folder,
          now,
        );
        // As an auto-add that's on registers (projects-ops.ts): new issues here are offered to it.
        if (told.autoAdd)
          ProjectItemsSql.setAutoAdd(sql, idParam(params, "projectId"), true);
      });
      return new Response(null, { status: 204 });
    }
    case "PUT /project-items/:number(\\d+)/:projectId(\\d+)": {
      const told = await statusOf(request);
      storage.transactionSync(() => {
        ProjectItemsSql.rejoin(sql, number(), {
          projectId: idParam(params, "projectId"),
          ...told,
        });
      });
      return new Response(null, { status: 204 });
    }
    case "DELETE /project-items/:number(\\d+)/:projectId(\\d+)": {
      const projectId = idParam(params, "projectId");
      // Taken from a folder's Project: judged on its folder, as an add is.
      if (ProjectItemsSql.folderOf(sql, projectId) !== undefined)
        ProjectItemsGate.mayMoveItem(
          sql,
          (await can(access, "issues:read")).paths,
          projectId,
        );
      storage.transactionSync(() => {
        ProjectItemsSql.leave(sql, number(), projectId);
      });
      return new Response(null, { status: 204 });
    }
    case "PUT /project-items/auto/:projectId(\\d+)": {
      // What's offered is every issue and pull request here, so the person must read both.
      const projectId = idParam(params, "projectId");
      const answer = await can(access, "issues:read");
      await can(access, "pulls:read");
      ProjectItemsGate.mayMoveItem(sql, answer.paths, projectId);
      storage.transactionSync(() => {
        if (
          ProjectItemsSql.countAutoAddsBut(sql, projectId) >=
          ProjectItemsOps.MAX_AUTO_ADD_PROJECTS
        )
          throw new HttpError({
            status: 422,
            type: "validation",
            message: `at most ${String(ProjectItemsOps.MAX_AUTO_ADD_PROJECTS)} Projects add from one repository by themselves`,
          });
        ProjectItemsSql.setAutoAdd(sql, projectId, true);
      });
      return new Response(null, { status: 204 });
    }
    case "DELETE /project-items/auto/:projectId(\\d+)":
      storage.transactionSync(() => {
        ProjectItemsSql.setAutoAdd(sql, idParam(params, "projectId"), false);
      });
      return new Response(null, { status: 204 });
    case "PUT /project-items/folders/:projectId(\\d+)": {
      // A link, and a relink here: judged on the new folder and on the one it replaces, since
      // lifting a folder's narrowing is a write to that folder too (rev-auth).
      const projectId = idParam(params, "projectId");
      const path = folderPath(await bodyOf(request));
      const answer = await can(access, "contents:write");
      ProjectItemsGate.mayRelink(sql, answer.paths, projectId, path);
      storage.transactionSync(() => {
        ProjectItemsSql.setFolder(sql, projectId, path);
      });
      return new Response(null, { status: 204 });
    }
    case "DELETE /project-items/folders/:projectId(\\d+)": {
      // An unlink lifts the folder's narrowing: judged on that folder.
      const projectId = idParam(params, "projectId");
      if (ProjectItemsSql.folderOf(sql, projectId) !== undefined) {
        const answer = await can(access, "contents:write");
        ProjectItemsGate.mayRelink(sql, answer.paths, projectId, undefined);
        storage.transactionSync(() => {
          ProjectItemsSql.setFolder(sql, projectId, null);
        });
      }
      return new Response(null, { status: 204 });
    }
    case "POST /project-items/folders/:projectId(\\d+)/writes": {
      // A write to an item of a folder's Project (its values, Status, position, a draft): judged on
      // the folder, as a commit to the folder's board was (5c7b1667b). Someone who can't read this
      // repository has no role here for its paths to narrow: their write is the Project's to judge.
      const projectId = idParam(params, "projectId");
      if (ProjectItemsSql.folderOf(sql, projectId) !== undefined) {
        const answer = await can(access, "issues:read").catch(
          (error: unknown) => {
            if (
              error instanceof HttpError &&
              (error.status === 404 || error.status === 403)
            )
              return undefined;
            throw error;
          },
        );
        if (answer !== undefined)
          ProjectItemsGate.mayMoveItem(sql, answer.paths, projectId);
      }
      return new Response(null, { status: 204 });
    }
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { routeProjectItems };
