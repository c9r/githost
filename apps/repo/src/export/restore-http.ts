// The restore's routes in RepoDomain, under `/export-restore/` (ASPECT_ROUTES; `/restore` is a deleted
// repository's undelete): what RepoService forwards
// for api's restore routes, with S(api, export) on the caller's seal (restore-service.ts). Bytes
// never come here; RepoService asks where they go and reports what it stored.
//
// - `POST /export-restore` {manifest} → 201 {id}
// - `POST /export-restore/publish` → {visibility}: after the commit, public again as the backup had it
// - `DELETE /export-restore/:id` → 204
// - `POST /export-restore/:id/tables/:table` {columns, rows} → {staged}
// - `POST /export-restore/:id/commit` → {rows}
// - `POST /export-restore/:id/keys/:part` {rows} → {restored, skipped, dropped}: before the commit (export-keys.ts)
// - `POST /export-restore/:id/key` {path} → {key}: where a whole object goes
// - `POST /export-restore/:id/stored` {path, size} → 204: a whole object stored
// - `POST /export-restore/:id/uploads` {path} → 201 {upload, partSize}
// - `GET /export-restore/:id/uploads/:upload` → {key, uploadId}: where its parts go
// - `POST /export-restore/:id/uploads/:upload/complete` {parts} → {size}
import { HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { R2UploadedPart } from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type * as Repo from "../repo/repo.ts";
import { EXPORT_ID } from "./export-http.ts";
import * as ExportKeys from "./export-keys.ts";
import * as RestoreOps from "./restore-ops.ts";

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const invalid = (message: string): never => {
  throw new HttpError({ status: 400, type: "validation", message });
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function body(request: Request): Promise<Record<string, unknown>> {
  let v: unknown;
  try {
    v = await request.json();
  } catch {
    return invalid("a JSON object body is required");
  }
  return isRecord(v) ? v : invalid("a JSON object body is required");
}

const pathOf = (b: Record<string, unknown>): string =>
  typeof b.path === "string" ? b.path : invalid("path is required");

/** A table's page: {columns: string[], rows: array[]} (B-7). */
function pageOf(b: Record<string, unknown>): {
  columns: string[];
  rows: unknown[][];
} {
  const { columns, rows } = b;
  if (
    !Array.isArray(columns) ||
    !columns.every((c) => typeof c === "string") ||
    !Array.isArray(rows)
  )
    return invalid("body must be {columns, rows}");
  const out: unknown[][] = [];
  for (const r of rows) {
    if (!Array.isArray(r)) return invalid("body must be {columns, rows}");
    out.push(r);
  }
  return { columns, rows: out };
}

/** An upload's parts: [{partNumber, etag}], none malformed (B-10). S3's quoted ETags unquoted. */
function partsOf(v: unknown): R2UploadedPart[] {
  const bad = (): never =>
    invalid("body must be {parts: [{partNumber, etag}]}");
  if (!Array.isArray(v) || v.length === 0) return bad();
  return v.map((p) =>
    isRecord(p) &&
    typeof p.partNumber === "number" &&
    Number.isInteger(p.partNumber) &&
    typeof p.etag === "string" &&
    p.etag !== ""
      ? { partNumber: p.partNumber, etag: p.etag.replace(/^"(.*)"$/, "$1") }
      : bad(),
  );
}

async function routeRestore(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { method } = routing.request;
  const request = routing.request;
  const [id, rest] = nextPathSegment(routing.path);
  if (id === undefined || id === "") {
    if (method !== "POST") return notFound();
    const b = await body(request);
    return json(await RestoreOps.start(access, b.manifest), 201);
  }
  if (id === "publish" && isPathEnd(rest) && method === "POST")
    return json(await RestoreOps.publish(access));
  if (!EXPORT_ID.test(id)) return notFound();
  if (isPathEnd(rest)) {
    if (method !== "DELETE") return notFound();
    await RestoreOps.drop(access, id);
    return new Response(null, { status: 204 });
  }
  const [what, afterWhat] = nextPathSegment(rest);
  const [arg, afterArg] = nextPathSegment(afterWhat);
  if (what === "commit" && isPathEnd(afterWhat) && method === "POST")
    return json(await RestoreOps.commit(access, id));
  if (
    what === "tables" &&
    arg !== undefined &&
    arg !== "" &&
    isPathEnd(afterArg) &&
    method === "POST"
  ) {
    const { columns, rows } = pageOf(await body(request));
    return json(await RestoreOps.rows(access, id, arg, columns, rows));
  }
  if (
    what === "keys" &&
    arg !== undefined &&
    arg !== "" &&
    isPathEnd(afterArg) &&
    method === "POST"
  )
    return json(
      await ExportKeys.restorePart(access, id, arg, await body(request)),
    );
  if (what === "key" && isPathEnd(afterWhat) && method === "POST")
    return json(await RestoreOps.key(access, id, pathOf(await body(request))));
  if (what === "stored" && isPathEnd(afterWhat) && method === "POST") {
    const b = await body(request);
    const size =
      typeof b.size === "number" && Number.isSafeInteger(b.size) && b.size >= 0
        ? b.size
        : invalid("size is required");
    await RestoreOps.stored(access, id, pathOf(b), size);
    return new Response(null, { status: 204 });
  }
  if (what === "uploads") {
    if (isPathEnd(afterWhat) && method === "POST")
      return json(
        await RestoreOps.upload(access, id, pathOf(await body(request))),
        201,
      );
    if (arg === undefined || !EXPORT_ID.test(arg)) return notFound();
    if (isPathEnd(afterArg) && method === "GET")
      return json(await RestoreOps.part(access, id, arg));
    const [sub, end] = nextPathSegment(afterArg);
    if (sub === "complete" && isPathEnd(end) && method === "POST")
      return json(
        await RestoreOps.complete(
          access,
          id,
          arg,
          partsOf((await body(request)).parts),
        ),
      );
  }
  return notFound();
}

export { routeRestore };
