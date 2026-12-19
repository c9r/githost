// RepoService's release asset streams (backend-service), on the caller's credential: the bytes go
// between the caller and R2 here, never through the Repo object, which holds the rows and decides.
// RepoService proves itself to its own object with its own claim, S(repo, "assets"), which only it
// mints (mint.ts): on the caller's seal for the reserve and the download, so the object's can()
// decides as for the caller; for the uploader's id for the complete, which may come after that
// seal expired (an upload of up to 2 GiB). The object's routes take no other claim.
//
// Bounds: the upload, 3 subrequests (the object's reserve, R2's put, the object's complete); a part
// of an upload in parts, 2 (the object's check, R2's uploadPart); the download, 2 (the object's
// check, R2's get). A refusal makes fewer. An upload in parts is begun and completed at the object
// (releases-ops.ts beginAsset, completeAssetParts): those carry no bytes.
import type { R2Object, R2UploadedPart } from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  type OpenedClaims,
  type ServiceSub,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import type { CollabAccess } from "../issues/issues-client.ts";
import * as Parse from "../issues/issues-parse.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as ReleasesClient from "./releases-client.ts";
import { RELEASES_SERVICE_ROUTES } from "./releases-routes.ts";
import {
  ASSET_PART_BYTES,
  MAX_ASSET_BYTES,
  MAX_ASSET_PARTS,
} from "./releases.ts";

const PURPOSE = "assets";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/** The bearer token of `request`, if any. */
function bearerOf(request: Request): string | undefined {
  const header = request.headers.get("Authorization");
  return header === null
    ? undefined
    : /^Bearer (.+)$/i.exec(header)?.[1]?.trim();
}

/** Who RepoService's claim acts for: the caller as its own claims say. */
function actingOf(
  opened: OpenedClaims | undefined,
  token: string | undefined,
  purpose: string = PURPOSE,
): ServiceSub {
  const c = opened?.claims;
  if (c?.kind === "service")
    switch (c.acting.kind) {
      case "on":
        return { kind: "service", purpose, on: c.acting.seal };
      case "anonymous":
        return { kind: "service", purpose, anonymous: true };
      case "for":
        return { kind: "service", purpose, for: c.acting.id };
    }
  if (
    token !== undefined &&
    (c?.kind === "user" ||
      c?.kind === "agent" ||
      c?.kind === "connector" ||
      c?.kind === "job")
  )
    return { kind: "service", purpose, on: token };
  throw new HttpError({
    status: 401,
    type: "unauthenticated",
    message:
      token === undefined
        ? "Requires authentication"
        : "This route takes other claims",
  });
}

/** The access for one call to the repository's object, under RepoService's claim `sub`. */
async function objectAccess(env: Env, sub: ServiceSub): Promise<CollabAccess> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub,
    rid: crypto.randomUUID(),
  });
  return { RepoDomain: env.RepoDomain, token };
}

/** `attachment` with the name as ASCII and as RFC 8187 UTF-8. */
function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const utf8 = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return 'attachment; filename="' + ascii + "\"; filename*=UTF-8''" + utf8;
}

/** `/repos/:repoId/releases/…` in repo's service scope. */
async function routeReleasesService(routing: Routing<Env>): Promise<Response> {
  const { env, request, url } = routing;
  const { route, params } = matchRoute(
    RELEASES_SERVICE_ROUTES,
    request.method,
    url.pathname,
  );
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, { keys, self: "repo" });
  requireAccepted(route, opened);
  const acting = actingOf(opened, bearerOf(request));
  const repoId = Parse.numberParam(params, "repoId");
  switch (route.method + " " + route.path) {
    case "POST /repos/:repoId(\\d+)/releases/:releaseId(\\d+)/assets":
      return await uploadAsset(
        env,
        request,
        url,
        acting,
        repoId,
        Parse.numberParam(params, "releaseId"),
      );
    case "PUT /repos/:repoId(\\d+)/releases/assets/:assetId(\\d+)/parts/:partNumber(\\d+)":
      return await uploadAssetPart(
        env,
        request,
        acting,
        repoId,
        Parse.numberParam(params, "assetId"),
        Parse.numberParam(params, "partNumber"),
      );
    case "GET /repos/:repoId(\\d+)/releases/assets/:assetId(\\d+)":
      return await downloadAsset(
        env,
        acting,
        repoId,
        Parse.numberParam(params, "assetId"),
      );
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

/**
 * Reserve at the object, stream the body to R2 as it arrives (exactly Content-Length bytes), then
 * complete with the size R2 stored. A body of another length is 400, and the asset stays
 * `uploading` until deleted or replaced by the next upload of its name an hour on.
 */
async function uploadAsset(
  env: Env,
  request: Request,
  url: URL,
  acting: ServiceSub,
  repoId: number,
  releaseId: number,
): Promise<Response> {
  const length = request.headers.get("Content-Length");
  if (length === null)
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "Content-Length is required",
    });
  const bytes = /^\d{1,13}$/.test(length) ? Number(length) : NaN;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_ASSET_BYTES)
    invalid("an asset is 1 byte to 2 GiB");
  const contentType =
    request.headers.get("Content-Type") ?? invalid("Content-Type is required");
  const name = url.searchParams.get("name") ?? invalid("name is required");
  const label = url.searchParams.get("label") ?? undefined;
  const body = request.body ?? invalid("the body is the asset's bytes");

  const reserved = await ReleasesClient.reserveAsset(
    await objectAccess(env, acting),
    repoId,
    releaseId,
    { name, label, contentType, bytes },
  );
  const { readable, writable } = new FixedLengthStream(bytes);
  // The bytes that came: a short body shows as R2's put failing while the pipe ends cleanly.
  let received = 0;
  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const piped = body
    .pipeThrough(counted)
    .pipeTo(writable)
    .then(
      () => received === bytes,
      () => false,
    );
  // A failed upload is removed at once (its name free for a retry, its bytes uncounted), within
  // the route's 3 calls: reserve, put, and this in place of the complete.
  const abort = async (): Promise<void> => {
    await ReleasesClient.abortAsset(
      await objectAccess(env, {
        kind: "service",
        purpose: PURPOSE,
        for: reserved.asset.uploader.accountId,
      }),
      repoId,
      reserved.asset.assetId,
    ).catch((error: unknown) => {
      // The reserve's expiry removes it later all the same (releases/expire-upload).
      console.error("abort after a failed upload failed", error);
    });
  };
  let stored: R2Object;
  try {
    stored = await env.packs.put(reserved.key, readable, {
      httpMetadata: { contentType },
    });
  } catch (error) {
    await abort();
    if (!(await piped)) return shortBody(bytes);
    throw error;
  }
  if (!(await piped)) {
    await abort();
    return shortBody(bytes);
  }
  const asset = await ReleasesClient.completeAsset(
    await objectAccess(env, {
      kind: "service",
      purpose: PURPOSE,
      for: reserved.asset.uploader.accountId,
    }),
    repoId,
    reserved.asset.assetId,
    { bytes: stored.size },
  );
  return new Response(JSON.stringify(asset), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * A part of the caller's upload in parts: the object checks it's the caller's and still uploading
 * (and keeps it from expiring), then R2 stores the body as it streams, exactly Content-Length bytes.
 * Nothing is removed on a failure: the part can be sent again.
 */
async function uploadAssetPart(
  env: Env,
  request: Request,
  acting: ServiceSub,
  repoId: number,
  assetId: number,
  partNumber: number,
): Promise<Response> {
  if (partNumber < 1 || partNumber > MAX_ASSET_PARTS)
    invalid("part numbers run from 1 to " + String(MAX_ASSET_PARTS));
  const length = request.headers.get("Content-Length");
  const body = request.body;
  if (length === null || body === null)
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "Content-Length is required",
    });
  const bytes = /^\d{1,13}$/.test(length) ? Number(length) : NaN;
  if (!(bytes >= 1 && bytes <= ASSET_PART_BYTES))
    throw new HttpError({
      status: 413,
      type: "too-large",
      message: "a part is 1 byte to " + String(ASSET_PART_BYTES) + " bytes",
    });
  const target = await ReleasesClient.assetPart(
    await objectAccess(env, acting),
    repoId,
    assetId,
  );
  const { readable, writable } = new FixedLengthStream(bytes);
  let received = 0;
  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const piped = body
    .pipeThrough(counted)
    .pipeTo(writable)
    .then(
      () => received === bytes,
      () => false,
    );
  let part: R2UploadedPart;
  try {
    part = await env.packs
      .resumeMultipartUpload(target.key, target.uploadId)
      .uploadPart(partNumber, readable);
  } catch (error) {
    if (!(await piped)) return shortBody(bytes);
    throw error;
  }
  if (!(await piped)) return shortBody(bytes);
  return new Response(
    JSON.stringify({ partNumber: part.partNumber, etag: part.etag }),
    { headers: { "Content-Type": "application/json" } },
  );
}

function shortBody(bytes: number): never {
  throw new HttpError({
    status: 400,
    type: "contract",
    message:
      "the body isn't the " + String(bytes) + " bytes Content-Length says",
  });
}

/** Check and count at the object, then stream R2's bytes back as an attachment. */
async function downloadAsset(
  env: Env,
  acting: ServiceSub,
  repoId: number,
  assetId: number,
): Promise<Response> {
  const d = await ReleasesClient.startDownload(
    await objectAccess(env, acting),
    repoId,
    assetId,
  );
  const object = await env.packs.get(d.key);
  if (object === null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Asset not found",
    });
  return new Response(object.body, {
    headers: {
      "Content-Type": d.contentType,
      "Content-Length": String(object.size),
      "Content-Disposition": attachment(d.name),
      // An uploaded HTML or SVG asset is never sniffed as active content, as on main.
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export { actingOf, attachment, bearerOf, objectAccess, routeReleasesService };
