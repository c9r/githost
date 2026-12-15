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
// `:r` is `owner%2Fname`, as backup.ts names it, or `:owner/:repo`.
import { HttpError } from "@githost/lib/http-error";
import * as ExportClient from "@githost/repo/export-client";
import { serviceClaim } from "../claims/service-claims.ts";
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

/** The caller's access to RepoService's export: 401 for a stranger. A start or an end is a write. */
async function access(call: RestCall): Promise<ExportClient.ExportAccess> {
  const caller = await callerOf(
    call,
    call.request.method === "GET" ? READ_METER : WRITE_METER,
  );
  if (caller.seal === undefined)
    throw new HttpError({
      status: 401,
      type: "requires_authentication",
      message: "Requires authentication",
    });
  return {
    RepoService: call.env.RepoService,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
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

export { exportRoute };
