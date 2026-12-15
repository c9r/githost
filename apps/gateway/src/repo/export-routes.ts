// Export and restore of one repository (docs/selfhost/backup.md): the routes. Repository admins only (api.ts).
// Every request makes a fixed number of subrequests (one or two Repo DO calls, at most one R2 call),
// and no body grows with the repository: rows move in pages of at most PAGE_BYTES, objects one per
// request (an export streams R2 to the client; a restore takes parts of at most PART bytes).
//
//   POST   …/export                                 → 201 manifest (a snapshot, kept a day)
//   GET    …/export/<id>                            → manifest
//   GET    …/export/<id>/tables/<table>?after=<n>   → {columns, rows, next}: next is the `after` of the next page, or null
//   GET    …/export/<id>/objects?prefix=<i>&cursor= → {objects: [{path, size}], cursor}: R2 objects under the manifest's prefixes[i]
//   GET    …/export/<id>/object?path=<path>         → the bytes (a pack: packs/{key}/…; else under a prefix)
//   DELETE …/export/<id>                            → 204
//
//   POST   …/restore {manifest}                     → 201 {id} (the repository must be empty)
//   POST   …/restore/<id>/tables/<table> {columns, rows} → {staged}
//   PUT    …/restore/<id>/object?path=<path>        → the object, at most PART bytes, stored under this repository's key
//   POST   …/restore/<id>/uploads?path=<path>       → {upload, partSize}: a larger object in parts
//   PUT    …/restore/<id>/uploads/<upload>/parts/<n>?path= → {partNumber, etag}
//   POST   …/restore/<id>/uploads/<upload>/complete?path= {parts} → {path, size}
//   POST   …/restore/<id>/commit                    → {rows}
import { IMPORT_UPLOAD_MS } from "./uploads";
import type { R2UploadedPart } from "@cloudflare/workers-types";
import { type Env, json, type repoStub } from "../env";
import { PART } from "../packstore";
import { isJsonObject, type Json, type JsonObject, parseJson } from "../json";
import {
  type ExportManifest,
  PAGE_BYTES,
  type RestoreManifest,
} from "./export";

type Who = { key: string; stub: ReturnType<typeof repoStub> };
const err = (status: number, message: string) => json({ message }, status);

/** The R2 key a manifest path names, for repository key `key`; undefined if the path isn't one the export can hold. */
export function objectKey(
  m: RestoreManifest,
  path: string,
  key: string,
): string | undefined {
  // "" holds no {key}, so it's refused here too.
  if (path.includes("..") || path.includes("//") || !path.includes("{key}"))
    return undefined;
  const pack = m.packs.find((p) => `packs/${p.key}` === path);
  if (pack !== undefined) return path.replace("{key}", key);
  if (path.startsWith("packs/")) return undefined;
  if (!m.prefixes.some((p) => path.startsWith(p) && path.length > p.length))
    return undefined;
  return path.replace("{key}", key);
}

/** The pack's key where it lies now (a fork's packs lie under its network's key). */
const exportedObjectKey = (
  m: ExportManifest,
  path: string,
): string | undefined => {
  const pack = m.packs.find((p) => `packs/${p.key}` === path);
  if (pack !== undefined) return `packs/${pack.r2}`;
  return objectKey(m, path, m.repo.key);
};

/** The route's path segments: an empty one (a trailing or doubled slash) is absent. */
const segments = (rest: string[]): (string | undefined)[] =>
  rest.map((s) => (s === "" ? undefined : s));
/** A query parameter: empty and missing are both undefined. */
const param = (url: URL, name: string): string | undefined => {
  const v = url.searchParams.get(name);
  return v === null || v === "" ? undefined : v;
};

const b64url = (s: string) =>
  btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** An upload id from its URL form; undefined if it isn't one. */
const unb64url = (s: string): string | undefined => {
  try {
    const id = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return id === "" ? undefined : id;
  } catch {
    return undefined;
  }
};

/** A client's `{partNumber, etag}`, or undefined. */
const uploadedPart = (v: Json): R2UploadedPart | undefined =>
  isJsonObject(v) &&
  typeof v.partNumber === "number" &&
  typeof v.etag === "string"
    ? { partNumber: v.partNumber, etag: v.etag }
    : undefined;

/** The body as a JSON object; undefined if it's larger than `max` or not one. */
async function jsonBody(
  req: Request,
  max: number,
): Promise<JsonObject | undefined> {
  const n = Number(req.headers.get("content-length") ?? NaN);
  if (n > max) return undefined;
  const t = await req.text();
  if (t.length > max) return undefined;
  try {
    const v = parseJson(t);
    return isJsonObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

export async function exportRoutes(
  req: Request,
  env: Env,
  url: URL,
  who: Who,
  rest: string[],
): Promise<Response> {
  const m = req.method;
  const [id, what, arg] = segments(rest);
  if (id === undefined) {
    if (m !== "POST") return err(405, "POST to start an export");
    return json(await who.stub.exportStart(), 201);
  }
  const man = await who.stub.exportManifest(id);
  if (man === undefined)
    return err(404, "no such export (it may have expired: start another)");
  if (what === undefined && m === "GET") return json(man);
  if (what === undefined && m === "DELETE") {
    await who.stub.exportDrop(id);
    return new Response(null, { status: 204 });
  }
  if (what === "tables" && arg !== undefined && m === "GET") {
    const after = Number(url.searchParams.get("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0)
      return err(400, "after must be a row number");
    const page = await who.stub.exportRows(id, arg, after);
    if (page === undefined) return err(404, "no such table in this export");
    if ("gone" in page) return err(409, page.gone);
    return json(page);
  }
  if (what === "objects" && m === "GET") {
    const i = Number(url.searchParams.get("prefix") ?? 0);
    const prefix = man.prefixes[i];
    if (prefix === undefined)
      return err(400, "prefix must index the manifest's prefixes");
    const real = prefix.replace("{key}", man.repo.key);
    const cursor = param(url, "cursor");
    const l = await env.packs.list({
      prefix: real,
      ...(cursor === undefined ? {} : { cursor }),
      limit: 1000,
    });
    const objects = l.objects
      .map((o) => ({ path: prefix + o.key.slice(real.length), size: o.size }))
      // CI caches are rebuilt by the next run (export.ts NOT_EXPORTED).
      .filter((o) => !o.path.startsWith("ci/{key}/cache/"));
    return json({ objects, cursor: l.truncated ? l.cursor : null });
  }
  if (what === "object" && m === "GET") {
    const path = param(url, "path");
    const k = path === undefined ? undefined : exportedObjectKey(man, path);
    if (k === undefined)
      return err(400, "path must be one of the export's packs or objects");
    const o = await env.packs.get(k);
    // Packs are pinned; another object can go meanwhile (a retention window, a deleted asset).
    if (o === null)
      return err(404, "no such object: deleted since it was listed");
    return new Response(o.body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(o.size),
        etag: o.httpEtag,
      },
    });
  }
  return err(404, "no such export route");
}

export async function restoreRoutes(
  req: Request,
  env: Env,
  url: URL,
  who: Who,
  rest: string[],
): Promise<Response> {
  const m = req.method;
  const [id, what, arg, sub, n] = segments(rest);
  const result = <T>(
    r: { ok: T } | { error: string; status: number },
    f: (v: T) => Response,
  ) => ("ok" in r ? f(r.ok) : err(r.status, r.error));
  if (id === undefined) {
    if (m !== "POST")
      return err(405, "POST an export's manifest to start a restore");
    const manifest = (await jsonBody(req, 4 << 20))?.manifest;
    if (!isJsonObject(manifest)) return err(400, "body must be {manifest}");
    // Its shape is restoreStart's to check (the format first).
    return result(await who.stub.restoreStart(manifest), (rid) =>
      json({ id: rid }, 201),
    );
  }
  if (what === "tables" && arg !== undefined && m === "POST") {
    const b = await jsonBody(req, 2 * PAGE_BYTES);
    if (
      b === undefined ||
      !Array.isArray(b.columns) ||
      !Array.isArray(b.rows) ||
      !b.columns.every((c) => typeof c === "string") ||
      !b.rows.every(Array.isArray)
    )
      return err(
        400,
        `body must be {columns, rows}, at most ${2 * PAGE_BYTES} bytes`,
      );
    return result(
      await who.stub.restoreRows(id, arg, b.columns, b.rows as unknown[][]),
      (staged) => json({ staged }),
    );
  }
  if (what === "commit" && m === "POST")
    return result(await who.stub.restoreCommit(id), (rows) => json({ rows }));
  if (what === "object" || what === "uploads") {
    const man = await who.stub.restoreManifest(id);
    if (!("ok" in man)) return err(man.status, man.error);
    const path = param(url, "path");
    const key =
      path === undefined ? undefined : objectKey(man.ok, path, who.key);
    if (path === undefined || key === undefined)
      return err(400, "path must be one of the export's packs or objects");
    if (what === "object" && m === "PUT") {
      const len = Number(req.headers.get("content-length") ?? NaN);
      if (!(len <= PART))
        return err(
          413,
          `send objects over ${PART} bytes in parts (POST …/uploads)`,
        );
      const o = await env.packs.put(key, req.body, {
        httpMetadata: {
          contentType:
            req.headers.get("content-type") ?? "application/octet-stream",
        },
      });
      return json({ path, size: o.size });
    }
    if (what === "uploads" && arg === undefined && m === "POST") {
      const up = await env.packs.createMultipartUpload(key);
      // The repository owns it until complete; past IMPORT_UPLOAD_MS it's aborted (uploads.ts).
      await who.stub.ownUpload(key, up.uploadId, Date.now() + IMPORT_UPLOAD_MS);
      return json({ upload: b64url(up.uploadId), partSize: PART }, 201);
    }
    const uploadId = arg === undefined ? undefined : unb64url(arg);
    if (uploadId === undefined) return err(404, "no such upload");
    const upload = env.packs.resumeMultipartUpload(key, uploadId);
    if (sub === "parts" && n !== undefined && m === "PUT") {
      const part = Number(n);
      const len = Number(req.headers.get("content-length") ?? NaN);
      if (!Number.isInteger(part) || part < 1 || part > 10000)
        return err(400, "part numbers run from 1");
      if (!(len <= PART) || req.body === null)
        return err(
          413,
          `a part is at most ${PART} bytes, with a content-length`,
        );
      const p = await upload.uploadPart(part, req.body);
      return json({ partNumber: p.partNumber, etag: p.etag });
    }
    if (sub === "complete" && m === "POST") {
      const raw = (await jsonBody(req, 1 << 20))?.parts;
      const parts = Array.isArray(raw)
        ? raw.map(uploadedPart).filter((p) => p !== undefined)
        : [];
      if (
        !Array.isArray(raw) ||
        parts.length === 0 ||
        parts.length < raw.length
      )
        return err(400, "body must be {parts: [{partNumber, etag}]}");
      const o = await upload.complete(parts);
      await who.stub.uploadEnded(uploadId);
      return json({ path, size: o.size });
    }
  }
  return err(404, "no such restore route");
}
