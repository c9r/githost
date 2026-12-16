// REST v3's releases and release assets (docs/api/repositories.md "Releases"): each one
// @githost/rest function on the caller's seal; the Repo object decides who may. An asset's bytes
// stream through the repo Worker's RepoService both ways (repo-service-client's uploadAsset and
// downloadAsset), never through api's memory: the request's body goes on as it came, and a
// download's body comes back as RepoService answers it.
//
// An asset too large for one request goes in parts: begun and completed at the Repo object (rest's
// beginAssetUpload, completeAssetUpload), each part streamed through RepoService as an upload is.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound (its BOUNDS), or for a
// download, RepoService's one call; each route's sum in routes.ts.
import { credentialed } from "@githost/rest/names";
import { HttpError } from "@githost/lib/http-error";
import {
  downloadAsset,
  uploadAsset,
  uploadAssetPart,
} from "@githost/repo/releases-service-client";
import type { Deps } from "@githost/rest/deps";
import { serviceClaim } from "../claims/service-claims.ts";
import * as Releases from "@githost/rest/releases";
import { repoByName } from "@githost/directory/read";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** A path's id (a release's, an asset's): 404 for anything else, as GitHub answers. */
function idOf(segment: string): number {
  const n = Number(segment);
  if (!/^[1-9]\d{0,15}$/.test(segment) || !Number.isSafeInteger(n))
    throw notFound();
  return n;
}

/** A write's deps: 401 for a stranger, before the body is read. */
async function writing(call: RestCall): Promise<Deps> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  return deps;
}

/** GitHub's media types that add each release's notes as HTML, `body_html`. */
const wantsNotesHtml = (request: Request): boolean =>
  /application\/vnd\.github(\.v3)?\.(html|full)\+json/.test(
    request.headers.get("accept") ?? "",
  );

/** @route GET /api/v3/repos/:owner/:repo/releases */
async function getReleases(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Releases.listReleases(
    deps,
    owner,
    name,
    pageQueryOf(call.url),
    wantsNotesHtml(call.request),
  );
  return pageResponse(deps.origin, call.url, page);
}

/**
 * @route GET /api/v3/repos/:owner/:repo/releases/latest
 * @route GET /api/v3/repos/:owner/:repo/releases/tags/:tag
 */
async function getRelease(
  call: RestCall,
  owner: string,
  name: string,
  which: Releases.Which,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(
    await Releases.getRelease(
      deps,
      owner,
      name,
      which,
      wantsNotesHtml(call.request),
    ),
  );
}

/** @route GET /api/v3/repos/:owner/:repo/releases/:release_id */
async function getReleaseById(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  return await getRelease(call, owner, name, {
    kind: "id",
    releaseId: idOf(id),
  });
}

/** @route POST /api/v3/repos/:owner/:repo/releases */
async function postRelease(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writing(call);
  const made = await Releases.createRelease(
    deps,
    owner,
    name,
    await bodyOf(call.request),
  );
  return json(made, 201, { Location: made.url });
}

/** @route PATCH /api/v3/repos/:owner/:repo/releases/:release_id */
async function patchRelease(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await writing(call);
  return json(
    await Releases.updateRelease(
      deps,
      owner,
      name,
      idOf(id),
      await bodyOf(call.request),
    ),
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/releases/:release_id */
async function deleteRelease(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await writing(call);
  await Releases.deleteRelease(deps, owner, name, idOf(id));
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/repos/:owner/:repo/releases/:release_id/assets */
async function getAssets(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Releases.listAssets(deps, owner, name, idOf(id)));
}

/**
 * The claim RepoService's asset streams take for the caller: its seal, as for the object's routes,
 * or for an anonymous reader S(api, collab) acting for no one (RepoService accepts a principal or a
 * front's collab claim). No subrequest: api signs it.
 */
async function streamToken(call: RestCall, deps: Deps): Promise<string> {
  return (
    deps.collab.token ??
    (await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "repo",
        purpose: "collab",
        acting: { kind: "anonymous" },
        rid: crypto.randomUUID(),
      },
      Date.now(),
    ))
  );
}

/**
 * @route POST /api/v3/repos/:owner/:repo/releases/:release_id/assets
 *
 * GitHub's upload_url: `?name=&label=`, the body the bytes, Content-Type and Content-Length
 * required (411 without the length, as GitHub's uploads host answers).
 */
async function postAsset(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const releaseId = idOf(id);
  const deps = await writing(call);
  const length = call.request.headers.get("content-length");
  const body = call.request.body;
  if (length === null || !/^\d{1,13}$/.test(length) || body === null)
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "Content-Length is required",
    });
  const p = call.url.searchParams;
  const asset = await Releases.uploadAsset(
    deps,
    async (repoId, release, meta, bytes) =>
      await uploadAsset(
        {
          RepoService: call.env.RepoService,
          token: await streamToken(call, deps),
        },
        repoId,
        release,
        meta,
        bytes,
      ),
    owner,
    name,
    releaseId,
    {
      name: p.get("name") ?? undefined,
      label: p.get("label") ?? undefined,
      contentType:
        call.request.headers.get("content-type") ?? "application/octet-stream",
      bytes: Number(length),
    },
    body,
  );
  return json(asset, 201);
}

/**
 * @route POST /api/v3/repos/:owner/:repo/releases/:release_id/assets/uploads
 *
 * An asset uploaded in parts begun: `?name=&label=`, `{size, content_type?}` → 201 with the asset,
 * its `asset_id` and `part_size`.
 */
async function postAssetUpload(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const releaseId = idOf(id);
  const deps = await writing(call);
  const p = call.url.searchParams;
  return json(
    await Releases.beginAssetUpload(
      deps,
      owner,
      name,
      releaseId,
      { name: p.get("name") ?? undefined, label: p.get("label") ?? undefined },
      await bodyOf(call.request),
    ),
    201,
  );
}

/**
 * @route PUT /api/v3/repos/:owner/:repo/releases/assets/:asset_id/parts/:n
 *
 * A part of an upload in parts, the body its bytes (Content-Length required, 411 without), streamed
 * to RepoService → `{part_number, etag}`.
 */
async function putAssetPart(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
  n: string,
): Promise<Response> {
  const assetId = idOf(id);
  const partNumber = /^\d{1,6}$/.test(n) ? Number(n) : NaN;
  const deps = await writing(call);
  const length = call.request.headers.get("content-length");
  const body = call.request.body;
  if (length === null || !/^\d{1,13}$/.test(length) || body === null)
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "Content-Length is required",
    });
  return json(
    await Releases.uploadAssetPart(
      deps,
      async (repoId, asset, part, bytes, stream) =>
        await uploadAssetPart(
          {
            RepoService: call.env.RepoService,
            token: await streamToken(call, deps),
          },
          repoId,
          asset,
          part,
          bytes,
          stream,
        ),
      owner,
      name,
      assetId,
      partNumber,
      Number(length),
      body,
    ),
  );
}

/**
 * @route POST /api/v3/repos/:owner/:repo/releases/assets/:asset_id/complete
 *
 * `{parts: [{part_number, etag}]}`: the upload in parts completed → 201 with the asset.
 */
async function postAssetComplete(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await writing(call);
  return json(
    await Releases.completeAssetUpload(
      deps,
      owner,
      name,
      idOf(id),
      await bodyOf(call.request),
    ),
    201,
  );
}

/**
 * @route GET /api/v3/repos/:owner/:repo/releases/assets/:asset_id
 *
 * The asset's JSON, or with `Accept: application/octet-stream` its bytes, streamed through from
 * RepoService (the directory's repository (1), RepoService's download (1)).
 */
async function getAsset(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const assetId = idOf(id);
  const deps = await depsOf(call, READ_METER);
  if (call.request.headers.get("accept") !== "application/octet-stream")
    return json(await Releases.getAsset(deps, owner, name, assetId));
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return await downloadAsset(
    { RepoService: call.env.RepoService, token: await streamToken(call, deps) },
    d.id,
    assetId,
  );
}

/** @route PATCH /api/v3/repos/:owner/:repo/releases/assets/:asset_id */
async function patchAsset(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await writing(call);
  return json(
    await Releases.updateAsset(
      deps,
      owner,
      name,
      idOf(id),
      await bodyOf(call.request),
    ),
  );
}

/** @route DELETE /api/v3/repos/:owner/:repo/releases/assets/:asset_id */
async function deleteAsset(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await writing(call);
  await Releases.deleteAsset(deps, owner, name, idOf(id));
  return new Response(null, { status: 204 });
}

export {
  deleteAsset,
  deleteRelease,
  getAsset,
  getAssets,
  getRelease,
  getReleaseById,
  getReleases,
  patchAsset,
  patchRelease,
  postAsset,
  postAssetComplete,
  postAssetUpload,
  postRelease,
  putAssetPart,
};
