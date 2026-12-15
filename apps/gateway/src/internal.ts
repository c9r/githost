import type { R2ObjectBody, R2UploadedPart } from "@cloudflare/workers-types";
import { type Env, json, repoStub, timingSafeEqual } from "./env";
import { repoOfStorage } from "./directory/repos-d1";
import { mirrorSync } from "./mirror-sync";
import { importKey, validImportObject } from "./imports";
import { ciInternal } from "./ci/internal";
import { isDispatchToken, verifyDispatchToken } from "./ci/dispatchtoken";
import {
  EGRESS_TOKEN_MS,
  type EgressClaims,
  isEgressToken,
  prefixOf,
  verifyEgressToken,
  verifyGrant,
} from "./engine-auth";
import {
  PART,
  packKey as storedPackKey,
  sliced,
  validPackKey,
} from "./packstore";

/** Search segment keys, after `search/`: `<repo>/<name>.seg`. */
const validSegmentKey = (key: string) =>
  /^[^/]+\/[A-Za-z0-9-]+\.seg$/.test(key);

/** An R2 object as a response, its body re-sliced. R2 bodies are bytes; the binding's types say ReadableStream<any>. */
const objectResponse = (obj: R2ObjectBody): Response =>
  new Response(sliced(obj.body as ReadableStream<Uint8Array>), {
    headers: {
      "content-length": String(obj.size),
      "content-type": "application/octet-stream",
    },
  });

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
const forbidden = () => new Response("forbidden\n", { status: 403 });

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
    return scope !== undefined ? ciInternal(req, env, url, scope) : forbidden();
  }
  // The engine's door: the token engineFetch minted for the call it's serving (engine-auth.ts),
  // good for storage under the prefixes it names and nothing else. The engine never holds
  // INTERNAL_SECRET, so nothing a pushed pack could make it do opens more.
  const egress = req.headers.get("x-githost-egress");
  let scope: EgressClaims | undefined;
  if (isEgressToken(egress)) {
    scope = await verifyEgressToken(env, egress);
    if (
      scope === undefined ||
      !/^\/internal\/(packs|search|imports)\//.test(url.pathname)
    )
      return forbidden();
  } else {
    // Unset or empty, the secret opens nothing.
    const secret = env.INTERNAL_SECRET ?? "";
    if (secret === "" || !timingSafeEqual(cred, secret)) return forbidden();
    if (url.pathname.startsWith("/internal/ci/"))
      return ciInternal(req, env, url, undefined);
    // The directory D1's migrations, run after a deploy or upgrade (src/mirror-sync.ts); the same
    // handler as the site administrator's POST /api/admin/mirror/sync, which production uses.
    if (url.pathname === "/internal/mirror/sync" && req.method === "POST")
      return mirrorSync(env);
  }
  /** With a token: writes only under its own repository's prefix; reads there, or under a
   * prefix this call holds a grant for (`x-githost-grant`, engine-auth.ts). */
  const allowed = async (key: string, write: boolean) => {
    if (scope === undefined) return true;
    const p = prefixOf(key);
    if (p === undefined) return false;
    if (p === scope.w) return true;
    return (
      !write &&
      (await verifyGrant(
        env,
        scope,
        p,
        req.headers.get("x-githost-grant") ?? "",
      ))
    );
  };
  const imp = /^\/internal\/imports\/(.+)$/.exec(url.pathname)?.[1];
  if (imp !== undefined && req.method === "GET") {
    if (!validImportObject(imp))
      return new Response("not found\n", { status: 404 });
    if (!(await allowed(imp, false))) return forbidden();
    const obj = await env.packs.get(importKey(imp));
    if (obj === null) return new Response("not found\n", { status: 404 });
    return objectResponse(obj);
  }
  const m =
    /^\/internal\/(packs|search)\/([^/]+\/[^/]+)(?:\/uploads(?:\/([^/]+)(?:\/(\d+|complete))?)?)?$/.exec(
      url.pathname,
    );
  if (m === null) return new Response("not found\n", { status: 404 });
  const [, kind, key, uploadId, part] = m;
  if (key === undefined) return new Response("not found\n", { status: 404 });
  if (kind === "packs" ? !validPackKey(key) : !validSegmentKey(key))
    return new Response("not found\n", { status: 404 });
  const isUpload = url.pathname.includes("/uploads");
  if (!(await allowed(key, isUpload || req.method !== "GET")))
    return forbidden();
  const packKey =
    kind === "packs" ? storedPackKey : (k: string) => `search/${k}`;
  const sized = (): number | Response => {
    const len = Number(req.headers.get("content-length"));
    return req.body !== null && len > 0 && len <= PART
      ? len
      : new Response(`body of 1..${PART} bytes with a length required\n`, {
          status: 411,
        });
  };
  if (!isUpload && req.method === "GET") {
    const obj = await env.packs.get(packKey(key));
    if (obj === null) return new Response("not found\n", { status: 404 });
    return objectResponse(obj);
  }
  if (!isUpload && req.method === "PUT") {
    const len = sized();
    if (len instanceof Response) return len;
    await env.packs.put(packKey(key), req.body);
    return new Response(null, { status: 201 });
  }
  if (!isUpload && req.method === "DELETE") {
    await env.packs.delete(packKey(key));
    return new Response(null, { status: 204 });
  }
  // The repository's Repo DO owns each multipart upload under its storage (repo/uploads.ts): it
  // hears when one starts and when it ends, and aborts one past EGRESS_TOKEN_MS (no engine call
  // can continue it then) that never ended: an engine that died mid-upload. 2 calls each way.
  const owner = async () => {
    const p = prefixOf(key);
    const full = p === undefined ? undefined : await repoOfStorage(env, p);
    return full === undefined ? undefined : repoStub(env, full);
  };
  if (isUpload && uploadId === undefined && req.method === "POST") {
    const up = await env.packs.createMultipartUpload(packKey(key));
    await (
      await owner()
    )?.ownUpload(packKey(key), up.uploadId, Date.now() + EGRESS_TOKEN_MS);
    return json({ uploadId: up.uploadId }, 201);
  }
  if (uploadId !== undefined) {
    const up = env.packs.resumeMultipartUpload(packKey(key), uploadId);
    if (part !== undefined && part !== "complete" && req.method === "PUT") {
      const len = sized();
      if (len instanceof Response) return len;
      const p = await up.uploadPart(Number(part), req.body!);
      return json({ partNumber: p.partNumber, etag: p.etag });
    }
    if (part === "complete" && req.method === "POST") {
      const parts = await req.json<R2UploadedPart[]>();
      await up.complete(parts);
      await (await owner())?.uploadEnded(uploadId);
      return new Response(null, { status: 201 });
    }
    if (part === undefined && req.method === "DELETE") {
      await up.abort();
      await (await owner())?.uploadEnded(uploadId);
      return new Response(null, { status: 204 });
    }
  }
  return new Response("not found\n", { status: 404 });
}
