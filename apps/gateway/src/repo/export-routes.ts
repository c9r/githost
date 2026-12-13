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
import { type Env, json, type repoStub } from "../env";
import { PART } from "../packstore";
import { type ExportManifest, PAGE_BYTES } from "./export";

type Who = { key: string; stub: ReturnType<typeof repoStub> };
const err = (status: number, message: string) => json({ message }, status);

/** The R2 key a manifest path names, for repository key `key`; null if the path isn't one the export can hold. */
export function objectKey(
  m: ExportManifest,
  path: string,
  key: string,
): string | null {
  if (
    !path ||
    path.includes("..") ||
    path.includes("//") ||
    !path.includes("{key}")
  )
    return null;
  const pack = m.packs.find((p) => `packs/${p.key}` === path);
  if (pack) return path.replace("{key}", key);
  if (path.startsWith("packs/")) return null;
  if (!m.prefixes.some((p) => path.startsWith(p) && path.length > p.length))
    return null;
  return path.replace("{key}", key);
}

/** The pack's key where it lies now (a fork's packs lie under its network's key). */
const exportedObjectKey = (m: ExportManifest, path: string): string | null => {
  const pack = m.packs.find((p) => `packs/${p.key}` === path);
  if (pack) return `packs/${pack.r2}`;
  return objectKey(m, path, m.repo.key);
};

const b64url = (s: string) =>
  btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => {
  try {
    return atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
};

async function jsonBody(
  req: Request,
  max: number,
): Promise<Record<string, unknown> | null> {
  const n = Number(req.headers.get("content-length") ?? NaN);
  if (n > max) return null;
  const t = await req.text();
  if (t.length > max) return null;
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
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
  const [id, what, arg] = rest;
  if (!id) {
    if (m !== "POST") return err(405, "POST to start an export");
    return json(await who.stub.exportStart(), 201);
  }
  const man = await who.stub.exportManifest(id);
  if (!man)
    return err(404, "no such export (it may have expired: start another)");
  if (!what && m === "GET") return json(man);
  if (!what && m === "DELETE") {
    await who.stub.exportDrop(id);
    return new Response(null, { status: 204 });
  }
  if (what === "tables" && arg && m === "GET") {
    const after = Number(url.searchParams.get("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0)
      return err(400, "after must be a row number");
    const page = await who.stub.exportRows(id, arg, after);
    if (page && "gone" in page) return err(409, page.gone);
    return page ? json(page) : err(404, "no such table in this export");
  }
  if (what === "objects" && m === "GET") {
    const i = Number(url.searchParams.get("prefix") ?? 0);
    const prefix = man.prefixes[i];
    if (!prefix) return err(400, "prefix must index the manifest's prefixes");
    const real = prefix.replace("{key}", man.repo.key);
    const cursor = url.searchParams.get("cursor");
    const l = await env.PACKS.list({
      prefix: real,
      ...(cursor ? { cursor } : {}),
      limit: 1000,
    });
    const objects = l.objects
      .map((o) => ({ path: prefix + o.key.slice(real.length), size: o.size }))
      // CI caches are rebuilt by the next run (export.ts NOT_EXPORTED).
      .filter((o) => !o.path.startsWith("ci/{key}/cache/"));
    return json({ objects, cursor: l.truncated ? l.cursor : null });
  }
  if (what === "object" && m === "GET") {
    const k = exportedObjectKey(man, url.searchParams.get("path") ?? "");
    if (!k)
      return err(400, "path must be one of the export's packs or objects");
    const o = await env.PACKS.get(k);
    // Packs are pinned; another object can go meanwhile (a retention window, a deleted asset).
    if (!o) return err(404, "no such object: deleted since it was listed");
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
  const [id, what, arg, sub, n] = rest;
  const result = <T>(
    r: { ok: T } | { error: string; status: number },
    f: (v: T) => Response,
  ) => ("ok" in r ? f(r.ok) : err(r.status, r.error));
  if (!id) {
    if (m !== "POST")
      return err(405, "POST an export's manifest to start a restore");
    const b = await jsonBody(req, 4 << 20);
    if (!b?.manifest || typeof b.manifest !== "object")
      return err(400, "body must be {manifest}");
    return result(
      await who.stub.restoreStart(b.manifest as ExportManifest),
      (rid) => json({ id: rid }, 201),
    );
  }
  if (what === "tables" && arg && m === "POST") {
    const b = await jsonBody(req, 2 * PAGE_BYTES);
    if (
      !b ||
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
      await who.stub.restoreRows(
        id,
        arg,
        b.columns as string[],
        b.rows as unknown[][],
      ),
      (staged) => json({ staged }),
    );
  }
  if (what === "commit" && m === "POST")
    return result(await who.stub.restoreCommit(id), (rows) => json({ rows }));
  if (what === "object" || what === "uploads") {
    const man = await who.stub.restoreManifest(id);
    if (!("ok" in man)) return err(man.status, man.error);
    const path = url.searchParams.get("path") ?? "";
    const key = objectKey(man.ok, path, who.key);
    if (!key)
      return err(400, "path must be one of the export's packs or objects");
    if (what === "object" && m === "PUT") {
      const len = Number(req.headers.get("content-length") ?? NaN);
      if (!(len <= PART))
        return err(
          413,
          `send objects over ${PART} bytes in parts (POST …/uploads)`,
        );
      const o = await env.PACKS.put(key, req.body, {
        httpMetadata: {
          contentType:
            req.headers.get("content-type") ?? "application/octet-stream",
        },
      });
      return json({ path, size: o?.size ?? len });
    }
    if (what === "uploads" && !arg && m === "POST") {
      const up = await env.PACKS.createMultipartUpload(key);
      return json({ upload: b64url(up.uploadId), partSize: PART }, 201);
    }
    const uploadId = arg ? unb64url(arg) : null;
    if (!uploadId) return err(404, "no such upload");
    const upload = env.PACKS.resumeMultipartUpload(key, uploadId);
    if (sub === "parts" && n && m === "PUT") {
      const part = Number(n);
      const len = Number(req.headers.get("content-length") ?? NaN);
      if (!Number.isInteger(part) || part < 1 || part > 10000)
        return err(400, "part numbers run from 1");
      if (!(len <= PART) || !req.body)
        return err(
          413,
          `a part is at most ${PART} bytes, with a content-length`,
        );
      const p = await upload.uploadPart(part, req.body);
      return json({ partNumber: p.partNumber, etag: p.etag });
    }
    if (sub === "complete" && m === "POST") {
      const b = await jsonBody(req, 1 << 20);
      const parts = Array.isArray(b?.parts)
        ? (b!.parts as { partNumber: number; etag: string }[])
        : null;
      if (!parts?.length)
        return err(400, "body must be {parts: [{partNumber, etag}]}");
      const o = await upload.complete(parts);
      return json({ path, size: o.size });
    }
  }
  return err(404, "no such restore route");
}
