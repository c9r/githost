import { type Env, json, timingSafeEqual } from "./env";
import { mirrorSync } from "./mirror-sync";
import { importKey, validImportObject } from "./imports";
import { ciInternal } from "./ci/internal";
import { isDispatchToken, verifyDispatchToken } from "./ci/dispatchtoken";
import {
  PART,
  packKey as storedPackKey,
  sliced,
  validPackKey,
} from "./packstore";

/** Search segment keys, after `search/`: `<repo>/<name>.seg`. */
const validSegmentKey = (key: string) =>
  /^[^/]+\/[A-Za-z0-9-]+\.seg$/.test(key);

/**
 * The engine's door to R2. Each request makes one R2 call (charter: bounded subrequests) and
 * carries at most PART bytes (bounded bodies); the engine drives multipart loops.
 *   GET    /internal/imports/<repo>/<id>                 an uploaded import (one get)
 *   GET    /internal/packs/<key>                         the whole pack, streamed (one get)
 *   PUT    /internal/packs/<key>                         a pack of at most PART bytes (one put)
 *   DELETE /internal/packs/<key>                         a refused pack the engine stored (one delete)
 *   POST   /internal/packs/<key>/uploads                 → {uploadId}
 *   PUT    /internal/packs/<key>/uploads/<id>/<n>        part n (1-based, at most PART) → {partNumber, etag}
 *   POST   /internal/packs/<key>/uploads/<id>/complete   [{partNumber, etag}] → 201
 *   DELETE /internal/packs/<key>/uploads/<id>            abort
 * Search index segments (the engine's, design: program repo projects/search) use the same five
 * routes at /internal/search/<repo>/<name>.seg; the R2 key is the path after /internal/.
 */
export async function internal(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const cred = req.headers.get("x-githost-secret") ?? "";
  // The CI runner's door: its dispatch's token, scoped to that dispatch (ci/dispatchtoken.ts).
  // The runner never holds INTERNAL_SECRET, so nothing a job finds opens the routes below.
  if (isDispatchToken(cred)) {
    const scope = url.pathname.startsWith("/internal/ci/")
      ? await verifyDispatchToken(env, cred)
      : undefined;
    return scope !== undefined
      ? ciInternal(req, env, url, scope)
      : new Response("forbidden\n", { status: 403 });
  }
  if (!env.INTERNAL_SECRET || !timingSafeEqual(cred, env.INTERNAL_SECRET))
    return new Response("forbidden\n", { status: 403 });
  if (url.pathname.startsWith("/internal/ci/"))
    return ciInternal(req, env, url, undefined);
  // The D1 read copies' writers, woken after a deploy or upgrade (src/mirror-sync.ts); the same
  // handler as the site administrator's POST /api/admin/mirror/sync, which production uses.
  if (url.pathname === "/internal/mirror/sync" && req.method === "POST")
    return mirrorSync(env);
  const imp = /^\/internal\/imports\/(.+)$/.exec(url.pathname)?.[1];
  if (imp !== undefined && req.method === "GET") {
    if (!validImportObject(imp))
      return new Response("not found\n", { status: 404 });
    const obj = await env.PACKS.get(importKey(imp));
    if (!obj) return new Response("not found\n", { status: 404 });
    return new Response(sliced(obj.body), {
      headers: {
        "content-length": String(obj.size),
        "content-type": "application/octet-stream",
      },
    });
  }
  const m =
    /^\/internal\/(packs|search)\/([^/]+\/[^/]+)(?:\/uploads(?:\/([^/]+)(?:\/(\d+|complete))?)?)?$/.exec(
      url.pathname,
    );
  if (!m) return new Response("not found\n", { status: 404 });
  const [, kind, key, uploadId, part] = m;
  if (key === undefined) return new Response("not found\n", { status: 404 });
  if (kind === "packs" ? !validPackKey(key) : !validSegmentKey(key))
    return new Response("not found\n", { status: 404 });
  const packKey =
    kind === "packs" ? storedPackKey : (k: string) => `search/${k}`;
  const isUpload = url.pathname.includes("/uploads");
  const sized = (): number | Response => {
    const len = Number(req.headers.get("content-length"));
    return req.body && len > 0 && len <= PART
      ? len
      : new Response(`body of 1..${PART} bytes with a length required\n`, {
          status: 411,
        });
  };
  if (!isUpload && req.method === "GET") {
    const obj = await env.PACKS.get(packKey(key));
    if (!obj) return new Response("not found\n", { status: 404 });
    return new Response(sliced(obj.body), {
      headers: {
        "content-length": String(obj.size),
        "content-type": "application/octet-stream",
      },
    });
  }
  if (!isUpload && req.method === "PUT") {
    const len = sized();
    if (len instanceof Response) return len;
    await env.PACKS.put(packKey(key), req.body);
    return new Response(null, { status: 201 });
  }
  if (!isUpload && req.method === "DELETE") {
    await env.PACKS.delete(packKey(key));
    return new Response(null, { status: 204 });
  }
  if (isUpload && !uploadId && req.method === "POST") {
    const up = await env.PACKS.createMultipartUpload(packKey(key));
    return json({ uploadId: up.uploadId }, 201);
  }
  if (uploadId) {
    const up = env.PACKS.resumeMultipartUpload(packKey(key), uploadId);
    if (part && part !== "complete" && req.method === "PUT") {
      const len = sized();
      if (len instanceof Response) return len;
      const p = await up.uploadPart(Number(part), req.body!);
      return json({ partNumber: p.partNumber, etag: p.etag });
    }
    if (part === "complete" && req.method === "POST") {
      const parts = (await req.json()) as R2UploadedPart[];
      await up.complete(parts);
      return new Response(null, { status: 201 });
    }
    if (!part && req.method === "DELETE") {
      await up.abort();
      return new Response(null, { status: 204 });
    }
  }
  return new Response("not found\n", { status: 404 });
}
