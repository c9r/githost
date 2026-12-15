// The dependency cache's runner door in RepoService (the gateway's ci/cache.ts cacheInternal): the
// R2 calls around each of the Repo's decisions (ci-caches-ops.ts), since RepoService holds the
// packs bucket. Under the dispatch's claims, passed on as they came; the Repo checks them and that
// the job is a running one of that dispatch.
//
//   POST /ci/:repoId/dispatches/:id/jobs/:jobId/caches/lookup            Repo 1
//   GET  /ci/:repoId/dispatches/:id/jobs/:jobId/caches/:cacheId          Repo 1 + R2 1 (streamed)
//   POST /ci/:repoId/dispatches/:id/jobs/:jobId/caches                   Repo 1 (+ its Tenant 1) + R2 1 + Repo 1
//   PUT  /ci/:repoId/dispatches/:id/jobs/:jobId/caches/:cacheId/parts/:n Repo 1 + R2 1
//   POST /ci/:repoId/dispatches/:id/jobs/:jobId/caches/:cacheId/complete R2 1 + Repo 1 (+ R2 1 to delete a refused one)
//   POST /ci/:repoId/dispatches/:id/jobs/:jobId/caches/:cacheId/abort    Repo 1 + R2 1
//
// Bound: 3 subrequests (a start whose record fails aborts its upload in that call's place). A
// multipart upload the runner never ends is aborted by its entry's ci/abandon-cache,
// STALE_UPLOAD_MS after the reservation, when its row stops holding room; the bucket's abort rule
// for incomplete uploads (docs/selfhost/deploy.md) is the backstop.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { callRepo } from "../issues/issues-client.ts";
import type * as Ci from "./ci.ts";
import { CACHE_PART } from "./ci-caches-ops.ts";

/** The path's ids and what follows `caches`, or undefined when it isn't a cache path. */
function cachePath(path: string):
  | {
      readonly repoId: number;
      readonly dispatchId: string;
      readonly jobId: number;
      readonly rest: readonly string[];
    }
  | undefined {
  const m =
    /^\/([1-9]\d{0,15})\/dispatches\/([A-Za-z0-9_-]{1,128})\/jobs\/([1-9]\d{0,15})\/caches((?:\/[^/]+){0,3})$/.exec(
      path,
    );
  if (m === null) return undefined;
  return {
    repoId: Number(m[1]),
    dispatchId: m[2] ?? "",
    jobId: Number(m[3]),
    rest: (m[4] ?? "").split("/").slice(1),
  };
}

const bad = (status: number, message: string): never => {
  throw new HttpError({
    status,
    type: status === 404 ? "not-found" : "validation",
    message,
  });
};

/** A small JSON body (at most 1 MiB), as an object; 400 otherwise. */
async function smallJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 1 << 20) return bad(400, "body must be a JSON object");
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v))
      return v as Record<string, unknown>;
  } catch {
    // below
  }
  return bad(400, "body must be a JSON object");
}

const json = (v: unknown, status = 200): Response =>
  new Response(JSON.stringify(v), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** Parts as the runner sends them to complete an upload: `[{partNumber, etag}]`. */
function partsOf(
  raw: unknown,
  most: number,
): { partNumber: number; etag: string }[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > most)
    return bad(
      400,
      "parts must be 1.." + String(most) + " of [{partNumber, etag}]",
    );
  return raw.map((p: unknown) => {
    const n: unknown =
      typeof p === "object" && p !== null
        ? Reflect.get(p, "partNumber")
        : undefined;
    const etag: unknown =
      typeof p === "object" && p !== null ? Reflect.get(p, "etag") : undefined;
    if (
      typeof n !== "number" ||
      !Number.isInteger(n) ||
      n < 1 ||
      typeof etag !== "string"
    )
      return bad(400, "a part is {partNumber, etag}");
    return { partNumber: n, etag };
  });
}

/** `/ci/:repoId/dispatches/:id/jobs/:jobId/caches…`, or undefined for any other path. */
async function routeCacheService(
  routing: Routing<Env>,
): Promise<Response | undefined> {
  const at = cachePath(routing.path);
  if (at === undefined) return undefined;
  const { env, request } = routing;
  const header = request.headers.get("authorization");
  const token =
    header === null ? undefined : /^Bearer (\S+)$/i.exec(header)?.[1];
  if (token === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "The dispatch's claims are required",
    });
  const access = { RepoDomain: env.RepoDomain, token };
  const base =
    "/ci/dispatches/" +
    encodeURIComponent(at.dispatchId) +
    "/jobs/" +
    String(at.jobId) +
    "/caches";
  const repo = async <T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<T> =>
    (await callRepo(access, at.repoId, method, base + path, body)).json<T>();
  const method = request.method;
  const [first, second, third] = at.rest;

  if (first === undefined && method === "POST") {
    const reserved = await repo<Ci.CacheReserved>(
      "POST",
      "",
      await smallJson(request),
    );
    const up = await env.packs.createMultipartUpload(reserved.key);
    try {
      await repo<Ci.CacheObject>(
        "POST",
        "/" + String(reserved.cacheId) + "/upload",
        {
          uploadId: up.uploadId,
        },
      );
    } catch (error) {
      // Unrecorded, the upload's id is nobody's: abort it now (its entry's ci/abandon-cache
      // releases the hold).
      await up.abort().catch(() => undefined);
      throw error;
    }
    return json(
      {
        cacheId: reserved.cacheId,
        scope: reserved.scope,
        uploadId: up.uploadId,
        partSize: reserved.partSize,
      },
      201,
    );
  }
  if (first === "lookup" && second === undefined && method === "POST")
    return json(
      await repo<Ci.CacheLookup>("POST", "/lookup", await smallJson(request)),
    );
  if (first === undefined || !/^[1-9]\d{0,15}$/.test(first))
    return bad(404, "not found");
  const id = "/" + first;
  if (second === undefined && method === "GET") {
    const obj = await repo<Ci.CacheObject>("GET", id);
    const got = await env.packs.get(obj.key);
    if (got === null) return bad(404, "the cache entry's archive is missing");
    return new Response(got.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(got.size),
      },
    });
  }
  if (second === "parts" && third !== undefined && method === "PUT") {
    const part = Number(third);
    const uploadId = request.headers.get("x-githost-upload-id");
    const len = Number(request.headers.get("content-length"));
    if (uploadId === null || uploadId === "")
      return bad(400, "x-githost-upload-id is required");
    if (request.body === null || !(Number.isInteger(len) && len > 0))
      return bad(411, "a part needs a content-length");
    if (len > CACHE_PART)
      return bad(413, "a part is at most " + String(CACHE_PART) + " bytes");
    const may = await repo<Ci.CachePart>("POST", id + "/part", {
      uploadId,
      part,
    });
    const p = await env.packs
      .resumeMultipartUpload(may.key, may.uploadId)
      .uploadPart(part, request.body);
    return json({ partNumber: p.partNumber, etag: p.etag });
  }
  if (
    (second === "complete" || second === "abort") &&
    third === undefined &&
    method === "POST"
  ) {
    const v = await smallJson(request);
    const uploadId = v["uploadId"];
    if (typeof uploadId !== "string" || uploadId === "")
      return bad(400, "uploadId is required");
    if (second === "abort") {
      const c = await repo<Ci.CacheObject>("POST", id + "/abort", { uploadId });
      await env.packs
        .resumeMultipartUpload(c.key, uploadId)
        .abort()
        .catch(() => undefined);
      return new Response(null, { status: 204 });
    }
    const key = "ci/r" + String(at.repoId) + "/caches/" + first;
    const parts = partsOf(v["parts"], Math.ceil((10 * 2 ** 30) / CACHE_PART));
    const stored = await env.packs
      .resumeMultipartUpload(key, uploadId)
      .complete(parts);
    const done = await repo<Ci.CacheDone>("POST", id + "/complete", {
      uploadId,
      size: stored.size,
    });
    if ("remove" in done) {
      await env.packs.delete(key);
      return bad(400, done.error);
    }
    return json(done);
  }
  return bad(404, "not found");
}

export { routeCacheService };
