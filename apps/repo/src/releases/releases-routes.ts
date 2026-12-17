// The releases aspect's routes: within the repository's object `r<repoId>` (RELEASES_ROUTES), and
// RepoService's three streams (RELEASES_SERVICE_ROUTES), which carry an asset's bytes between the
// caller and R2 so they never pass through the object. A tag travels as one path segment, its
// slashes encoded (`v1%2Frc`).
//
// Bounds: each object route makes at most can()'s one Tenant call, but an upload in parts' begin (3:
// can(), the storage plan, R2's create) and complete (2: can(), R2's complete). The upload is 3 calls
// (the object's reserve, R2's put, the object's complete); a part 2 (the object, R2's uploadPart);
// the download 2 (the object, R2's get).
import {
  anonymous,
  job,
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

/** RepoService calling its own object on the caller's behalf: S(repo, "assets"). */
const ASSETS = service(["repo"], "assets");

const callers = [principal, job, COLLAB];

/**
 * Who may ask a read: anyone, signed out too (as issues' reads), since web calls on the viewer's own
 * seal and a stranger has none. can() still decides: a private repository's reads 404 to them, and
 * drafts show only to writers.
 */
const readers = [anonymous, principal, job, COLLAB];

const RELEASES_ROUTES: readonly Route[] = [
  {
    aspect: "releases",
    method: "GET",
    path: "/releases",
    accepts: readers,
    subrequests: 1,
    summary:
      "`?before=<releaseId>&limit=<1..100>` (30 when absent): releases newest first by id, {items: Release.Val[], next, latest}, `next` the last id when the page is full, `latest` the latest release's id, on this page or not. Drafts only to a caller with contents:write (contents:read).",
  },
  {
    aspect: "releases",
    method: "POST",
    path: "/releases",
    accepts: callers,
    subrequests: 2,
    summary:
      "Release.Create → 201 Release.Val (contents:write). The tag is created at `target` (a branch, a tag or a commit's 40-hex id, one the engine's read more when no branch is at it; the default branch when absent) when it doesn't exist and the release isn't a draft. 422 a bad tag or target, or `already_exists` for a tag with a release.",
  },
  {
    aspect: "releases",
    method: "GET",
    path: "/releases/latest",
    accepts: readers,
    subrequests: 1,
    summary:
      "The latest release: the newest published that isn't a draft or a prerelease, or as `makeLatest` said (contents:read). 404 when there's none.",
  },
  {
    aspect: "releases",
    method: "GET",
    path: "/releases/tags",
    accepts: readers,
    subrequests: 1,
    summary:
      "The published releases of up to 100 tags, ?tag= repeated (contents:read): {items: OfTag[]}, drafts never. 422 past 100.",
  },
  {
    aspect: "releases",
    method: "GET",
    path: "/releases/tags/:tag",
    accepts: readers,
    subrequests: 1,
    summary:
      "The release of a tag, the tag one encoded segment (contents:read). 404 when there's none, or it's a draft and the caller may not write.",
  },
  {
    aspect: "releases",
    method: "GET",
    path: "/releases/:releaseId(\\d+)",
    accepts: readers,
    subrequests: 1,
    summary:
      "A release (contents:read). 404 when there's none, or it's a draft and the caller may not write.",
  },
  {
    aspect: "releases",
    method: "PATCH",
    path: "/releases/:releaseId(\\d+)",
    accepts: callers,
    subrequests: 2,
    summary:
      "Release.Patch → Release.Val (contents:write). Publishing a draft sets publishedAt and creates its tag if it must; a new tag too. 422 as for POST.",
  },
  {
    aspect: "releases",
    method: "DELETE",
    path: "/releases/:releaseId(\\d+)",
    accepts: callers,
    subrequests: 1,
    summary:
      "Delete a release and its assets (contents:write): 204. Its tag stays; its assets' bytes are deleted from R2 after, by the queue.",
  },
  {
    aspect: "releases",
    method: "GET",
    path: "/releases/:releaseId(\\d+)/assets",
    accepts: readers,
    subrequests: 1,
    summary:
      "The release's uploaded assets, by id, at most 100: AssetVal[] (contents:read; a draft's, contents:write).",
  },
  {
    aspect: "releases",
    method: "POST",
    path: "/releases/:releaseId(\\d+)/assets/reserve",
    accepts: [ASSETS],
    subrequests: 1,
    summary:
      "RepoService only, on the caller's seal: {name, label?, contentType, bytes} → 201 {asset, key}, the asset `uploading` and `key` its R2 key (contents:write). 422 a name the release has, more than 1000 assets, or bytes outside 1 to 2 GiB.",
  },
  {
    aspect: "releases",
    method: "POST",
    path: "/releases/:releaseId(\\d+)/assets/uploads",
    accepts: callers,
    subrequests: 3,
    summary:
      "An upload in parts begun: {name, label?, contentType, bytes} → 201 {asset, partSize}, the asset `uploading` (contents:write). Reserved as for RepoService's reserve, with the same 422s (can() 1, the storage plan 1), then R2's multipart upload created at its key (1), whose id the row keeps and no caller sees.",
  },
  {
    aspect: "releases",
    method: "GET",
    path: "/releases/assets/:assetId(\\d+)",
    accepts: readers,
    subrequests: 1,
    summary:
      "An asset (contents:read; an uploading one or a draft's, contents:write).",
  },
  {
    aspect: "releases",
    method: "PATCH",
    path: "/releases/assets/:assetId(\\d+)",
    accepts: callers,
    subrequests: 1,
    summary:
      "{name?, label?} → AssetVal (contents:write). 422 `already_exists` for a name the release has.",
  },
  {
    aspect: "releases",
    method: "DELETE",
    path: "/releases/assets/:assetId(\\d+)",
    accepts: callers,
    subrequests: 1,
    summary:
      "Delete an asset (contents:write): 204. Its bytes are deleted from R2 after, by the queue.",
  },
  {
    aspect: "releases",
    method: "POST",
    path: "/releases/assets/:assetId(\\d+)/complete",
    accepts: [ASSETS],
    subrequests: 0,
    summary:
      "RepoService only, for the uploader: {bytes} → AssetVal `uploaded`. 422 when the bytes aren't those reserved.",
  },
  {
    aspect: "releases",
    method: "POST",
    path: "/releases/assets/:assetId(\\d+)/abort",
    accepts: [ASSETS],
    subrequests: 0,
    summary:
      "RepoService only, for the uploader: an upload that failed, removed at once (its bytes uncounted and deleted by the queue) so its name may be uploaded again: 204. An uploaded asset is left alone.",
  },
  {
    aspect: "releases",
    method: "POST",
    path: "/releases/assets/:assetId(\\d+)/parts",
    accepts: [ASSETS],
    subrequests: 1,
    summary:
      "RepoService only, on the caller's seal: where a part of the caller's upload in parts goes, {key, uploadId} (contents:write). Its updated_at bumped, so an upload still sending parts doesn't expire. 403 not its uploader; 409 complete, or not uploaded in parts.",
  },
  {
    aspect: "releases",
    method: "POST",
    path: "/releases/assets/:assetId(\\d+)/parts/complete",
    accepts: callers,
    subrequests: 2,
    summary:
      "{parts: [{partNumber, etag}]} → AssetVal `uploaded` (contents:write, its uploader): R2's multipart upload completed (can() 1, R2 1). 400 parts R2 refuses (the upload stays); 422 a size other than the one reserved, the asset removed; 403 not its uploader; 409 not uploaded in parts. An uploaded asset is answered again.",
  },
  {
    aspect: "releases",
    method: "POST",
    path: "/releases/assets/:assetId(\\d+)/download",
    accepts: [ASSETS],
    subrequests: 1,
    summary:
      "RepoService only, on the caller's seal: contents:read (a draft's assets, contents:write), one download counted → {key, name, contentType, bytes}.",
  },
];

/** RepoService's asset streams, on the caller's credential. */
const RELEASES_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "releases",
    method: "POST",
    path: "/repos/:repoId(\\d+)/releases/:releaseId(\\d+)/assets",
    accepts: callers,
    subrequests: 3,
    summary:
      "Upload an asset: `?name=&label=`, the body its bytes, Content-Type and Content-Length required (411 without the length) → 201 AssetVal. The object reserves (1), R2 stores the body as it streams (1), the object completes (1).",
  },
  {
    aspect: "releases",
    method: "PUT",
    path: "/repos/:repoId(\\d+)/releases/assets/:assetId(\\d+)/parts/:partNumber(\\d+)",
    accepts: callers,
    subrequests: 2,
    summary:
      "A part of an upload in parts, 1 to 10000, the body its bytes, 1 byte to 64 MiB with a Content-Length (411 without, 413 larger) → {partNumber, etag}. The object checks the caller is its uploader and keeps the upload alive (1), R2 stores the part as it streams (1). 400 a body of another length.",
  },
  {
    aspect: "releases",
    method: "GET",
    path: "/repos/:repoId(\\d+)/releases/assets/:assetId(\\d+)",
    accepts: callers,
    subrequests: 2,
    summary:
      "Download an asset: the object checks and counts it (1), R2's bytes stream back (1), with Content-Type, Content-Length and Content-Disposition: attachment.",
  },
];

export { RELEASES_ROUTES, RELEASES_SERVICE_ROUTES };
