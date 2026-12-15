// A repository's export (docs/selfhost/backup.md; design/export-restore.md), at main's paths so
// scripts/backup.ts calls the system as it called main. Each route is the caller (CALLER_CALLS)
// and one RepoService call on S(api, export) acting on the caller's seal
// (@githost/repo/export-client); RepoService and the Repo object do the rest, and an object's
// bytes stream through without api holding them. The repository's admins only (B-1).
//
//   POST   /api/repos/:r/export                              → 201 manifest
//   GET    /api/repos/:r/export/:id                          → manifest
//   GET    /api/repos/:r/export/:id/tables/:table?after=n    → {columns, rows, next}
//   GET    /api/repos/:r/export/:id/objects?prefix=i&cursor= → {objects: [{path, size}], cursor}
//   GET    /api/repos/:r/export/:id/object?path=             → the bytes
//   DELETE /api/repos/:r/export/:id                          → 204
//
// A restore into an empty repository, the same way (restoreRoute):
//
//   POST   /api/repos/:r/restore {manifest}                          → 201 {id}
//   POST   /api/repos/:r/restore/:id/tables/:table {columns, rows}   → {staged}
//   PUT    /api/repos/:r/restore/:id/object?path=                    → {path, size}
//   POST   /api/repos/:r/restore/:id/uploads?path=                   → 201 {upload, partSize}
//   PUT    /api/repos/:r/restore/:id/uploads/:u/parts/:n?path=       → {partNumber, etag}
//   POST   /api/repos/:r/restore/:id/uploads/:u/complete?path=       → {path, size}
//   POST   /api/repos/:r/restore/:id/commit                          → {rows}
//   DELETE /api/repos/:r/restore/:id                                 → 204
//
// `:r` is `owner%2Fname`, as backup.ts names it, or `:owner/:repo`. A site administrator goes on
// S(api, admin) instead (access, below): the operator's whole-instance backup.
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import * as ExportClient from "@githost/repo/export-client";
import { serviceClaim } from "../claims/service-claims.ts";
import { isSiteAdmin } from "./org-people-ops.ts";
import { json } from "./rest-http.ts";
import {
  callerOf,
  READ_METER,
  WRITE_METER,
  type RestCall,
} from "./rest-ops.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const notAllowed = (): HttpError =>
  new HttpError({ status: 405, type: "method", message: "Method Not Allowed" });

/**
 * The caller's access to RepoService's export: 401 for a stranger. A start or an end is a write.
 * A site administrator (auth's word, asked for a person on their own full credential: 1 call)
 * exports and restores any repository on S(api, admin), as main's administrator did: the operator's
 * backup (`pnpm backup backup`). A site administrator holds no role on a repository they aren't
 * in, and this door opens export and restore only. Anyone else goes on their own seal, and the
 * Repo asks for the repository's admins (members:admin).
 */
async function access(call: RestCall): Promise<ExportClient.ExportAccess> {
  const caller = await callerOf(
    call,
    call.request.method === "GET" ? READ_METER : WRITE_METER,
  );
  const p = caller.principal;
  if (caller.seal === undefined || p === undefined)
    throw new HttpError({
      status: 401,
      type: "requires_authentication",
      message: "Requires authentication",
    });
  const admin = await isSiteAdmin(call, caller, p);
  return {
    RepoService: call.env.RepoService,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      admin
        ? {
            callee: "repo",
            purpose: "admin",
            acting: { kind: "for", id: p.id },
            rid: caller.rid,
          }
        : {
            callee: "repo",
            purpose: "export",
            acting: { kind: "on", seal: caller.seal },
            rid: caller.rid,
          },
      caller.now,
    ),
  };
}

/** `rest`: the segments after `export`. */
async function exportRoute(
  call: RestCall,
  owner: string,
  name: string,
  rest: readonly string[],
): Promise<Response> {
  const { method } = call.request;
  const query = call.url.searchParams;
  const [id, what, table] = rest;
  if (id === undefined) {
    if (method !== "POST") throw notAllowed();
    return json(await ExportClient.start(await access(call), owner, name), 201);
  }
  if (what === undefined) {
    if (method === "GET")
      return json(
        await ExportClient.manifest(await access(call), owner, name, id),
      );
    if (method === "DELETE") {
      await ExportClient.drop(await access(call), owner, name, id);
      return new Response(null, { status: 204 });
    }
    throw notAllowed();
  }
  if (method !== "GET") throw notAllowed();
  if (what === "tables" && table !== undefined && rest.length === 3)
    return json(
      await ExportClient.page(
        await access(call),
        owner,
        name,
        id,
        table,
        query.get("after") ?? "0",
      ),
    );
  if (rest.length !== 2) throw notFound();
  if (what === "objects")
    return json(
      await ExportClient.objects(
        await access(call),
        owner,
        name,
        id,
        query.get("prefix") ?? "0",
        query.get("cursor") ?? "",
      ),
    );
  if (what === "object") {
    const res = await ExportClient.object(
      await access(call),
      owner,
      name,
      id,
      query.get("path") ?? "",
    );
    return new Response(res.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": res.headers.get("Content-Length") ?? "",
      },
    });
  }
  throw notFound();
}

/**
 * `rest`: the segments after `restore`. Carried to RepoService as it came, the body streamed with
 * its length (an object's bytes don't stop here); RepoService checks each route's shape and bound.
 */
async function restoreRoute(
  call: RestCall,
  owner: string,
  name: string,
  rest: readonly string[],
): Promise<Response> {
  const res = await ExportClient.restore(
    await access(call),
    owner,
    name,
    rest,
    call.url.search,
    {
      method: call.request.method,
      body: call.request.body,
      length: call.request.headers.get("Content-Length"),
    },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  if (res.status === 204) return new Response(null, { status: 204 });
  return json(await res.json(), res.status);
}

export { exportRoute, restoreRoute };
