// The instance's Projects, for its backup and the restore of one (githost/githost#190; scripts/backup.ts):
//
//   GET    /api/admin/projects?limit=&after=                         → [{id, owner, number}], by id
//   POST   /api/admin/projects/:id/export                            → 201 manifest
//   GET    /api/admin/projects/:id/export/:export                    → manifest
//   GET    /api/admin/projects/:id/export/:export/tables/:table?after= → {columns, rows, next}
//   DELETE /api/admin/projects/:id/export/:export                    → 204
//
//   POST   /api/admin/projects/restore {manifest}                    → 201 {id, restore}
//   POST   /api/admin/projects/:id/restore/:restore/tables/:table {columns, rows} → {staged}
//   POST   /api/admin/projects/:id/restore/:restore/commit           → {rows, repositories}
//   POST   /api/admin/projects/:id/restore/:restore/repositories/:repo → 204
//   DELETE /api/admin/projects/:id/restore/:restore                  → 204
//
// A site administrator's, and the first five the instance's backup too (instance-export.ts), which
// reads every Project, private ones and drafts included. Not its own admins': a Project has no
// export of one's own. The Project's object does the rest (repo's projects-export.ts and
// projects-restore.ts).
//
// Each answer that carries rows or a manifest is digested (rest/export-ops.ts), so what a backup
// keeps rests on what arrived.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), then the directory's page (1) or
// one call to repo (1); a backup token's start is recorded at auth (1).
import { instanceProjects } from "@githost/directory/project-reads";
import { reads } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { INSTANCE_RESTORE } from "@githost/lib/restore-run";
import * as ProjectsBackup from "@githost/repo/projects-backup-client";
import { serviceClaim } from "../claims/service-claims.ts";
import { digested } from "../rest/export-ops.ts";
import { limitOf, pageOf } from "./admin-lists.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";
import { recordBackupExport } from "./export-token.ts";
import { isExportCaller } from "./instance-export.ts";
import { isRestoreCaller } from "./instance-restore.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};
const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });
};

/** A Project's or a repository's id: digits, and no more than an id has. */
function idOf(s: string | undefined): number {
  const n = /^[1-9]\d{0,15}$/.test(s ?? "") ? Number(s) : NaN;
  return Number.isSafeInteger(n) ? n : notFound();
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** An export's or a restore's id. */
const handleOf = (s: string | undefined): string =>
  s !== undefined && UUID.test(s) ? s : notFound();

async function bodyOf(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "body must be a JSON object",
    });
  }
}

type Who = Awaited<ReturnType<typeof siteAdmin>>;

/**
 * A Project's restore, on S(api, instance-restore): only the instance's own restore
 * (admin/instance-restore.ts) gets here, never a person's token, a site administrator's included.
 */
async function restoreAccessOf(
  call: AdminCall,
  who: Who,
): Promise<ProjectsBackup.ProjectsBackupAccess> {
  if (!isRestoreCaller(who.caller))
    throw new HttpError({
      status: 403,
      type: "restore-only",
      message:
        "Only the instance's own restore writes a backup into a Project: POST /api/admin/restore",
    });
  return await accessOf(call, who, INSTANCE_RESTORE);
}

async function accessOf(
  call: AdminCall,
  { caller, req }: Who,
  purpose: "admin" | typeof INSTANCE_RESTORE = "admin",
): Promise<ProjectsBackup.ProjectsBackupAccess> {
  return {
    RepoService: call.env.RepoService,
    ProjectDomain: call.env.ProjectDomain,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose,
        acting: { kind: "for", id: caller.principal.id },
        rid: req.rid,
      },
      req.now,
    ),
  };
}

/** @route GET /api/admin/projects */
async function getInstanceProjects(call: AdminCall): Promise<Response> {
  await siteAdmin(call);
  const url = new URL(call.request.url);
  const after = url.searchParams.get("after") ?? "";
  if (after !== "" && !/^\d{1,16}$/.test(after))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "after must be the id a page's link names",
    });
  const page = await instanceProjects(
    reads(call.env.directory),
    Number(after),
    limitOf(url),
  );
  return pageOf(
    url,
    page.items,
    page.next === undefined ? undefined : String(page.next),
  );
}

/** A Project's export: `s` the segments after `/api/admin/projects/:id/export`. */
async function exportRoute(
  call: AdminCall,
  who: Who,
  id: number,
  s: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const access = await accessOf(call, who);
  if (s.length === 0) {
    if (method !== "POST") return notAllowed();
    const manifest = await ProjectsBackup.startExport(access, id);
    const { caller, req } = who;
    if (isExportCaller(caller) && caller.token !== undefined)
      await recordBackupExport(
        call.env,
        { adminId: caller.principal.id, token: caller.token },
        { project: id },
        req,
      );
    return digested(Response.json(manifest, { status: 201 }));
  }
  const open = handleOf(s[0]);
  if (s.length === 1) {
    if (method === "GET")
      return digested(
        Response.json(await ProjectsBackup.manifest(access, id, open)),
      );
    if (method !== "DELETE") return notAllowed();
    await ProjectsBackup.dropExport(access, id, open);
    return new Response(null, { status: 204 });
  }
  const table = s[2];
  if (s.length !== 3 || s[1] !== "tables" || table === undefined)
    return notFound();
  if (method !== "GET") return notAllowed();
  const after = new URL(call.request.url).searchParams.get("after") ?? "0";
  return digested(
    Response.json(await ProjectsBackup.page(access, id, open, table, after)),
  );
}

/** A Project's restore: `s` the segments after `/api/admin/projects/:id/restore`. */
async function restoreRoute(
  call: AdminCall,
  who: Who,
  id: number,
  s: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const restore = handleOf(s[0]);
  const [, what, last] = s;
  const access = await restoreAccessOf(call, who);
  if (s.length === 1) {
    if (method !== "DELETE") return notAllowed();
    await ProjectsBackup.dropRestore(access, id, restore);
    return new Response(null, { status: 204 });
  }
  if (method !== "POST") return notAllowed();
  if (s.length === 2 && what === "commit")
    return Response.json(
      await ProjectsBackup.commitRestore(access, id, restore),
    );
  if (s.length === 3 && what === "tables" && last !== undefined)
    return Response.json(
      await ProjectsBackup.restoreRows(
        access,
        id,
        restore,
        last,
        await bodyOf(call.request),
      ),
    );
  if (s.length === 3 && what === "repositories") {
    await ProjectsBackup.restoreRepository(access, id, restore, idOf(last));
    return new Response(null, { status: 204 });
  }
  return notFound();
}

/** @route /api/admin/projects: `s` the segments after it. */
async function routeAdminProjects(
  call: AdminCall,
  s: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  if (s.length === 0)
    return method === "GET" ? getInstanceProjects(call) : notAllowed();
  if (s.length === 1 && s[0] === "restore") {
    if (method !== "POST") return notAllowed();
    const who = await siteAdmin(call);
    return Response.json(
      await ProjectsBackup.startRestore(
        await restoreAccessOf(call, who),
        await bodyOf(call.request),
      ),
      { status: 201 },
    );
  }
  // Who's asking first: a refusal says nothing about which paths exist.
  const who = await siteAdmin(call);
  const id = idOf(s[0]);
  if (s[1] !== "export" && s[1] !== "restore") return notFound();
  return s[1] === "export"
    ? exportRoute(call, who, id, s.slice(2))
    : restoreRoute(call, who, id, s.slice(2));
}

export { routeAdminProjects };
