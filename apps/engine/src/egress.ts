// EngineEgress: the Container's only way out (apps/gateway/src/internal.ts, its engine door, copied;
// program design/repo-packs.md, "EngineEgress"). EngineDomain registers it for each start with the
// repository in its props, so the egress knows which repository it serves without trusting the
// Container. Each request makes one R2 call and carries at most PART bytes; the Container drives
// multipart loops. A multipart upload's start, completion and abort also tell the repository's
// EngineDomain, which owns the upload until it ends and aborts it past its deadline (uploads.ts):
// those requests make two calls.
//   GET    /internal/imports/<repo>/<id>                 an uploaded import (one get)
//   GET    /internal/packs/<key>                         the whole pack, streamed (one get)
//   PUT    /internal/packs/<key>                         a pack of at most PART bytes (one put)
//   DELETE /internal/packs/<key>                         a refused pack the engine stored (one delete)
//   POST   /internal/packs/<key>/uploads                 → {uploadId}
//   PUT    /internal/packs/<key>/uploads/<id>/<n>        part n (1-based, at most PART) → {partNumber, etag}
//   POST   /internal/packs/<key>/uploads/<id>/complete   [{partNumber, etag}] → 201
//   DELETE /internal/packs/<key>/uploads/<id>            abort
// Search index segments use the same five routes at /internal/search/<repo>/<name>.seg; the R2 key
// is the path after /internal/.
//
// Every request carries the egress token EngineDomain minted for the call it serves
// (egress-auth.ts): writes only under that call's repository, and its lasting objects (packs/,
// search/) only when the token says so (`p`: a push, a job, a merge); reads there or under a prefix
// the call holds a read grant for (`x-githost-grant`).

import type {
  R2Bucket,
  R2ObjectBody,
  R2UploadedPart,
} from "@cloudflare/workers-types";
import {
  type EgressClaims,
  type EngineSecrets,
  isEgressToken,
  prefixOf,
  verifyEgressToken,
  verifyGrant,
} from "./egress-auth.ts";
import {
  PART,
  packKey as storedPackKey,
  sliced,
  validPackKey,
} from "./packstore.ts";

/** Search segment keys, after `search/`: `<repo>/<name>.seg`. */
const validSegmentKey = (key: string): boolean =>
  /^[^/]+\/[A-Za-z0-9-]+\.seg$/.test(key);

/** An import's upload, as the Container reads it back: `tmp/imports/<repo>/<uuid>`. */
const importKey = (object: string): string => `tmp/imports/${object}`;
/** `<repo>/<uuid>`, as /internal/imports/<object> takes it. */
const validImportObject = (o: string): boolean =>
  /^[^/]+\/[0-9a-f-]{36}$/.test(o);

/** An R2 object as a response, its body re-sliced. */
const objectResponse = (obj: R2ObjectBody): Response =>
  new Response(sliced(obj.body), {
    headers: {
      "content-length": String(obj.size),
      "content-type": "application/octet-stream",
    },
  });

const forbidden = (): Response => new Response("forbidden\n", { status: 403 });
const notFound = (): Response => new Response("not found\n", { status: 404 });
const json = (v: unknown, status = 200): Response =>
  Response.json(v, { status });

/** The EngineDomain that owns a repository's multipart uploads (uploads.ts). */
export interface UploadOwner {
  /** Started: abort at `until` unless it ends first. */
  own(
    repo: string,
    key: string,
    uploadId: string,
    until: number,
  ): Promise<void>;
  /** Completed or aborted. */
  ended(repo: string, uploadId: string): Promise<void>;
}

/**
 * What the egress needs: the bucket, the secrets its tokens derive from, the start's repository,
 * and the uploads' owner.
 */
export interface EgressContext {
  packs: R2Bucket;
  uploads: UploadOwner;
  secrets: EngineSecrets;
  /** The repository this Container start serves (the entrypoint's props); undefined: any. */
  repo: string | undefined;
  now: number;
}

/** One egress request: its token checked, then at most one R2 call. */
export async function egress(
  req: Request,
  c: EgressContext,
): Promise<Response> {
  const url = new URL(req.url);
  const token = req.headers.get("x-githost-egress");
  if (!isEgressToken(token)) return forbidden();
  const scope: EgressClaims | undefined = await verifyEgressToken(
    c.secrets,
    token,
    c.now,
  );
  if (
    scope === undefined ||
    (c.repo !== undefined && scope.w !== c.repo) ||
    !/^\/internal\/(packs|search|imports)\//.test(url.pathname)
  )
    return forbidden();
  /**
   * Writes only under the call's own repository's prefix, lasting ones only with `p`; reads there,
   * or under a granted prefix.
   */
  const allowed = async (
    key: string,
    access: "read" | "tmp" | "write",
  ): Promise<boolean> => {
    const p = prefixOf(key);
    if (p === undefined) return false;
    if (p === scope.w) return access !== "write" || scope.p;
    return (
      access === "read" &&
      (await verifyGrant(
        c.secrets,
        scope,
        p,
        req.headers.get("x-githost-grant") ?? "",
      ))
    );
  };
  const imp = /^\/internal\/imports\/(.+)$/.exec(url.pathname)?.[1];
  if (imp !== undefined && req.method === "GET") {
    if (!validImportObject(imp)) return notFound();
    if (!(await allowed(imp, "read"))) return forbidden();
    const obj = await c.packs.get(importKey(imp));
    if (obj === null) return notFound();
    return objectResponse(obj);
  }
  const m =
    /^\/internal\/(packs|search)\/([^/]+\/[^/]+)(?:\/uploads(?:\/([^/]+)(?:\/(\d+|complete))?)?)?$/.exec(
      url.pathname,
    );
  if (m === null) return notFound();
  const [, kind, key, uploadId, part] = m;
  if (key === undefined) return notFound();
  if (kind === "packs" ? !validPackKey(key) : !validSegmentKey(key))
    return notFound();
  const isUpload = url.pathname.includes("/uploads");
  const packKey =
    kind === "packs" ? storedPackKey : (k: string): string => `search/${k}`;
  const access =
    !isUpload && req.method === "GET"
      ? "read"
      : packKey(key).startsWith("tmp/")
        ? "tmp"
        : "write";
  if (!(await allowed(key, access))) return forbidden();
  const sized = (): number | Response => {
    const len = Number(req.headers.get("content-length"));
    return req.body !== null && len > 0 && len <= PART
      ? len
      : new Response(`body of 1..${PART} bytes with a length required\n`, {
          status: 411,
        });
  };
  if (!isUpload && req.method === "GET") {
    const obj = await c.packs.get(packKey(key));
    if (obj === null) return notFound();
    return objectResponse(obj);
  }
  if (!isUpload && req.method === "PUT") {
    const len = sized();
    if (len instanceof Response) return len;
    await c.packs.put(packKey(key), req.body);
    return new Response(null, { status: 201 });
  }
  if (!isUpload && req.method === "DELETE") {
    await c.packs.delete(packKey(key));
    return new Response(null, { status: 204 });
  }
  if (isUpload && uploadId === undefined && req.method === "POST") {
    const up = await c.packs.createMultipartUpload(packKey(key));
    // Owned until it ends, at most as long as the token that can finish it.
    await c.uploads.own(scope.w, packKey(key), up.uploadId, scope.exp);
    return json({ uploadId: up.uploadId }, 201);
  }
  if (uploadId !== undefined) {
    const up = c.packs.resumeMultipartUpload(packKey(key), uploadId);
    if (part !== undefined && part !== "complete" && req.method === "PUT") {
      const len = sized();
      if (len instanceof Response) return len;
      if (req.body === null) return notFound();
      const p = await up.uploadPart(Number(part), req.body);
      return json({ partNumber: p.partNumber, etag: p.etag });
    }
    if (part === "complete" && req.method === "POST") {
      const parts = await req.json<R2UploadedPart[]>();
      await up.complete(parts);
      await c.uploads.ended(scope.w, uploadId);
      return new Response(null, { status: 201 });
    }
    if (part === undefined && req.method === "DELETE") {
      await up.abort();
      await c.uploads.ended(scope.w, uploadId);
      return new Response(null, { status: 204 });
    }
  }
  return notFound();
}
