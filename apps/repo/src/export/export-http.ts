// The export aspect's routes in RepoDomain, under `/export/` (ASPECT_ROUTES): what RepoService
// forwards for api's export routes, with S(api, export) on the caller's seal (export-service.ts).
//
// - `POST /export` → Manifest: a snapshot started (any open one replaced)
// - `GET /export/:id` → Manifest
// - `DELETE /export/:id` → 204
// - `GET /export/:id/tables/:table?after=n` → Page
// - `GET /export/:id/keys/:part?after=` → the keys, by login (export-keys.ts)
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import type * as Repo from "../repo/repo.ts";
import * as ExportKeys from "./export-keys.ts";
import * as ExportOps from "./export-ops.ts";

const EXPORT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** A page's `after`: a whole row number, 0 by default (B-3). */
function afterOf(url: URL): number {
  const raw = url.searchParams.get("after") ?? "0";
  const n = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n))
    throw new HttpError({
      status: 400,
      type: "validation",
      message: "after must be a row number",
    });
  return n;
}

async function routeExport(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { method, url } = routing.request;
  const [id, rest] = nextPathSegment(routing.path);
  if (id === undefined || id === "") {
    if (method !== "POST") return notFound();
    return json(await ExportOps.start(access), 201);
  }
  if (!EXPORT_ID.test(id)) return notFound();
  if (isPathEnd(rest)) {
    if (method === "GET") return json(await ExportOps.manifest(access, id));
    if (method === "DELETE") {
      await ExportOps.drop(access, id);
      return new Response(null, { status: 204 });
    }
    return notFound();
  }
  const [what, afterWhat] = nextPathSegment(rest);
  const [table, end] = nextPathSegment(afterWhat);
  if (
    what === "tables" &&
    table !== undefined &&
    table !== "" &&
    isPathEnd(end) &&
    method === "GET"
  )
    return json(await ExportOps.page(access, id, table, afterOf(new URL(url))));
  if (
    what === "keys" &&
    table !== undefined &&
    table !== "" &&
    isPathEnd(end) &&
    method === "GET"
  )
    return json(
      await ExportKeys.exportPart(
        access,
        id,
        table,
        new URL(url).searchParams.get("after"),
      ),
    );
  return notFound();
}

export { EXPORT_ID, afterOf, routeExport };
