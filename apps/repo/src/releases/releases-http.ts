// The releases aspect's handlers: every route of RELEASES_ROUTES, matched within its own table. A
// body this deploy can't read is a 400 contract error; a value out of range is 422 validation
// (releases-ops.ts). RepoService's three routes take only its own claim, S(repo, "assets"): on the
// caller's seal for the reserve and the download, so can() decides as for the caller; for the
// uploader's id for the complete, which comes after the upload, when that seal may have expired.
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { MAKE_LATEST } from "./releases.ts";
import type * as Releases from "./releases.ts";
import * as ReleasesOps from "./releases-ops.ts";
import { RELEASES_ROUTES } from "./releases-routes.ts";

/** How many releases a page answers when the caller doesn't say. */
const DEFAULT_LIMIT = 30;

function parseCreate(body: unknown): Releases.Create {
  const b = Parse.record(body);
  return {
    tag: Parse.str(b["tag"], "tag"),
    target: Parse.optStr(b["target"], "target"),
    name: Parse.nullableStr(b["name"], "name"),
    body: Parse.nullableStr(b["body"], "body"),
    draft: Parse.optBool(b["draft"], "draft"),
    prerelease: Parse.optBool(b["prerelease"], "prerelease"),
    makeLatest: Parse.optOneOf(MAKE_LATEST, b["makeLatest"], "makeLatest"),
  };
}

function parsePatch(body: unknown): Releases.Patch {
  const b = Parse.record(body);
  return {
    tag: Parse.optStr(b["tag"], "tag"),
    target: Parse.optStr(b["target"], "target"),
    name: Parse.nullableStr(b["name"], "name"),
    body: Parse.nullableStr(b["body"], "body"),
    draft: Parse.optBool(b["draft"], "draft"),
    prerelease: Parse.optBool(b["prerelease"], "prerelease"),
    makeLatest: Parse.optOneOf(MAKE_LATEST, b["makeLatest"], "makeLatest"),
  };
}

function parseAssetPatch(body: unknown): Releases.AssetPatch {
  const b = Parse.record(body);
  return {
    name: Parse.optStr(b["name"], "name"),
    label: Parse.nullableStr(b["label"], "label"),
  };
}

const bytesOf = (v: unknown): number =>
  typeof v === "number" ? v : Parse.contract("bytes must be a number");

function parseReserve(body: unknown): Releases.AssetReserve {
  const b = Parse.record(body);
  return {
    name: Parse.str(b["name"], "name"),
    label: Parse.optStr(b["label"], "label"),
    contentType: Parse.str(b["contentType"], "contentType"),
    bytes: bytesOf(b["bytes"]),
  };
}

function parseComplete(body: unknown): Releases.AssetComplete {
  return { bytes: bytesOf(Parse.record(body)["bytes"]) };
}

/** The uploader RepoService's complete claim is for: its `for` id. */
function uploaderOf(access: Repo.ContextAccess): Repo.AccountId {
  const c = access.claims;
  if (c?.kind === "service" && c.acting.kind === "for") return c.acting.id;
  throw new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "a complete is RepoService's, for the uploader",
  });
}

async function routeReleases(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    RELEASES_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  const releaseId = (): number => Parse.numberParam(params, "releaseId");
  const assetId = (): number => Parse.numberParam(params, "assetId");
  switch (route.method + " " + route.path) {
    case "GET /releases":
      return json(
        await ReleasesOps.listReleases(access, {
          before: Parse.queryInt(url, "before"),
          limit: Parse.queryLimit(url, DEFAULT_LIMIT),
          skip: skipParam(url),
        }),
      );
    case "POST /releases":
      return json(
        await ReleasesOps.createRelease(
          access,
          parseCreate(await readBody(request)),
          now,
        ),
        201,
      );
    case "GET /releases/latest":
      return json(await ReleasesOps.getRelease(access, { kind: "latest" }));
    case "GET /releases/tags":
      return json(
        await ReleasesOps.releasesOfTags(
          access,
          url.searchParams.getAll("tag"),
        ),
      );
    case "GET /releases/tags/:tag":
      return json(
        await ReleasesOps.getRelease(access, {
          kind: "tag",
          tag: Parse.param(params, "tag"),
        }),
      );
    case "GET /releases/:releaseId(\\d+)":
      return json(
        await ReleasesOps.getRelease(access, {
          kind: "id",
          releaseId: releaseId(),
        }),
      );
    case "PATCH /releases/:releaseId(\\d+)":
      return json(
        await ReleasesOps.updateRelease(
          access,
          releaseId(),
          parsePatch(await readBody(request)),
          now,
        ),
      );
    case "DELETE /releases/:releaseId(\\d+)":
      await ReleasesOps.deleteRelease(access, releaseId(), now);
      return new Response(null, { status: 204 });
    case "GET /releases/:releaseId(\\d+)/assets":
      return json(await ReleasesOps.listAssets(access, releaseId()));
    case "POST /releases/:releaseId(\\d+)/assets/reserve":
      return json(
        await ReleasesOps.reserveAsset(
          access,
          releaseId(),
          parseReserve(await readBody(request)),
          now,
        ),
        201,
      );
    case "GET /releases/assets/:assetId(\\d+)":
      return json(await ReleasesOps.getAsset(access, assetId()));
    case "PATCH /releases/assets/:assetId(\\d+)":
      return json(
        await ReleasesOps.updateAsset(
          access,
          assetId(),
          parseAssetPatch(await readBody(request)),
          now,
        ),
      );
    case "DELETE /releases/assets/:assetId(\\d+)":
      await ReleasesOps.deleteAsset(access, assetId(), now);
      return new Response(null, { status: 204 });
    case "POST /releases/assets/:assetId(\\d+)/complete":
      return json(
        ReleasesOps.completeAsset(
          access,
          assetId(),
          parseComplete(await readBody(request)),
          uploaderOf(access),
          now,
        ),
      );
    case "POST /releases/assets/:assetId(\\d+)/abort":
      ReleasesOps.abortAsset(access, assetId(), uploaderOf(access), now);
      return new Response(null, { status: 204 });
    case "POST /releases/assets/:assetId(\\d+)/download":
      return json(await ReleasesOps.downloadAsset(access, assetId(), now));
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

export { routeReleases, parseCreate, parsePatch };
