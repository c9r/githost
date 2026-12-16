// The releases aspect's typed client (backend-client): one function per route in
// releases-routes.ts, each one call to the repository's object `r<repoId>` on the caller's seal (or
// a front's on it). A tag goes as one segment: `v1/rc` travels as `v1%2Frc`. The reserve, a part's
// place, complete and download calls are RepoService's alone (S(repo, "assets")); an asset's bytes go
// through releases-service-client's uploadAsset, uploadAssetPart and downloadAsset.
import { pathSegment as seg, queryString, skipOf } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Releases from "./releases.ts";

const releasePath = (releaseId: number): string =>
  "/releases/" + seg(releaseId);
const assetPath = (assetId: number): string =>
  "/releases/assets/" + seg(assetId);

function whichPath(which: Releases.Which): string {
  switch (which.kind) {
    case "id":
      return releasePath(which.releaseId);
    case "tag":
      return "/releases/tags/" + seg(which.tag);
    case "latest":
      return "/releases/latest";
  }
}

/** `GET /releases?before=&limit=`: newest first; drafts only to a caller who may write. */
async function listReleases(
  access: CollabAccess,
  repoId: number,
  q: Releases.ListQuery,
): Promise<Releases.List> {
  const path =
    "/releases" +
    queryString({
      before: q.before ?? null,
      limit: q.limit ?? null,
      skip: skipOf(q),
    });
  return (await callRepo(access, repoId, "GET", path)).json<Releases.List>();
}

/** `GET /releases/tags?tag=…`: the published releases of up to MAX_TAGS_ASKED tags. */
async function releasesOfTags(
  access: CollabAccess,
  repoId: number,
  tags: readonly string[],
): Promise<{ readonly items: readonly Releases.OfTag[] }> {
  const q = new URLSearchParams(tags.map((t) => ["tag", t]));
  return (
    await callRepo(access, repoId, "GET", "/releases/tags?" + q.toString())
  ).json<{ readonly items: readonly Releases.OfTag[] }>();
}

/** `GET /releases/:id`, `/releases/tags/:tag` or `/releases/latest`; 404 when there's none. */
async function getRelease(
  access: CollabAccess,
  repoId: number,
  which: Releases.Which,
): Promise<Releases.Val> {
  return (
    await callRepo(access, repoId, "GET", whichPath(which))
  ).json<Releases.Val>();
}

/** `POST /releases`: 201, the tag created at the target when it must be. */
async function createRelease(
  access: CollabAccess,
  repoId: number,
  create: Releases.Create,
): Promise<Releases.Val> {
  return (
    await callRepo(access, repoId, "POST", "/releases", create)
  ).json<Releases.Val>();
}

/** `PATCH /releases/:id`. */
async function updateRelease(
  access: CollabAccess,
  repoId: number,
  releaseId: number,
  patch: Releases.Patch,
): Promise<Releases.Val> {
  return (
    await callRepo(access, repoId, "PATCH", releasePath(releaseId), patch)
  ).json<Releases.Val>();
}

/** `DELETE /releases/:id`: 204; its tag stays. */
async function deleteRelease(
  access: CollabAccess,
  repoId: number,
  releaseId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", releasePath(releaseId));
}

/** `GET /releases/:id/assets`: its uploaded assets, at most 100. */
async function listAssets(
  access: CollabAccess,
  repoId: number,
  releaseId: number,
): Promise<Releases.AssetVal[]> {
  return (
    await callRepo(access, repoId, "GET", releasePath(releaseId) + "/assets")
  ).json<Releases.AssetVal[]>();
}

/** `GET /releases/assets/:id`. */
async function getAsset(
  access: CollabAccess,
  repoId: number,
  assetId: number,
): Promise<Releases.AssetVal> {
  return (
    await callRepo(access, repoId, "GET", assetPath(assetId))
  ).json<Releases.AssetVal>();
}

/** `PATCH /releases/assets/:id {name?, label?}`. */
async function updateAsset(
  access: CollabAccess,
  repoId: number,
  assetId: number,
  patch: Releases.AssetPatch,
): Promise<Releases.AssetVal> {
  return (
    await callRepo(access, repoId, "PATCH", assetPath(assetId), patch)
  ).json<Releases.AssetVal>();
}

/** `DELETE /releases/assets/:id`: 204. */
async function deleteAsset(
  access: CollabAccess,
  repoId: number,
  assetId: number,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", assetPath(assetId));
}

/** `POST /releases/:id/assets/reserve` (RepoService): 201 {asset, key}. */
async function reserveAsset(
  access: CollabAccess,
  repoId: number,
  releaseId: number,
  reserve: Releases.AssetReserve,
): Promise<Releases.AssetReserved> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      releasePath(releaseId) + "/assets/reserve",
      reserve,
    )
  ).json<Releases.AssetReserved>();
}

/**
 * `POST /releases/:id/assets/uploads`: an upload in parts begun, 201 {asset, partSize}, the asset
 * `uploading` (contents:write; 422 as for the reserve).
 */
async function beginAsset(
  access: CollabAccess,
  repoId: number,
  releaseId: number,
  begin: Releases.AssetReserve,
): Promise<Releases.AssetBegun> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      releasePath(releaseId) + "/assets/uploads",
      begin,
    )
  ).json<Releases.AssetBegun>();
}

/** `POST /releases/assets/:id/parts` (RepoService, on the caller's seal): where a part goes. */
async function assetPart(
  access: CollabAccess,
  repoId: number,
  assetId: number,
): Promise<Releases.AssetPartTarget> {
  return (
    await callRepo(access, repoId, "POST", assetPath(assetId) + "/parts", {})
  ).json<Releases.AssetPartTarget>();
}

/** `POST /releases/assets/:id/parts/complete`: the upload in parts completed, the asset `uploaded`. */
async function completeAssetParts(
  access: CollabAccess,
  repoId: number,
  assetId: number,
  complete: Releases.AssetParts,
): Promise<Releases.AssetVal> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      assetPath(assetId) + "/parts/complete",
      complete,
    )
  ).json<Releases.AssetVal>();
}

/** `POST /releases/assets/:id/complete` (RepoService, for the uploader). */
async function completeAsset(
  access: CollabAccess,
  repoId: number,
  assetId: number,
  complete: Releases.AssetComplete,
): Promise<Releases.AssetVal> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      assetPath(assetId) + "/complete",
      complete,
    )
  ).json<Releases.AssetVal>();
}

/** `POST /releases/assets/:id/abort` (RepoService, for the uploader): a failed upload removed. */
async function abortAsset(
  access: CollabAccess,
  repoId: number,
  assetId: number,
): Promise<void> {
  await callRepo(access, repoId, "POST", assetPath(assetId) + "/abort");
}

/** `POST /releases/assets/:id/download` (RepoService): checked and counted, where its bytes are. */
async function startDownload(
  access: CollabAccess,
  repoId: number,
  assetId: number,
): Promise<Releases.AssetDownload> {
  return (
    await callRepo(access, repoId, "POST", assetPath(assetId) + "/download", {})
  ).json<Releases.AssetDownload>();
}

export {
  listReleases,
  getRelease,
  releasesOfTags,
  createRelease,
  updateRelease,
  deleteRelease,
  listAssets,
  getAsset,
  updateAsset,
  deleteAsset,
  reserveAsset,
  beginAsset,
  assetPart,
  completeAssetParts,
  abortAsset,
  completeAsset,
  startDownload,
};
