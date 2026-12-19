// The releases aspect's types: releases and their assets. Tables: releases, release_assets. An
// asset's bytes live in R2 (the packs bucket) at assetKey(); RepoService streams them in and out,
// never through the Repo DO, which holds only the rows and decides who may.
import type * as Repo from "../repo/repo.ts";

/** At most this many assets a release, uploading ones included. */
const MAX_ASSETS = 1000;
/** At most this many assets a release's value lists (and `GET /releases/:id/assets` answers). */
const LISTED_ASSETS = 100;
/** An asset is 1 byte to 2 GiB (GitHub's limit). */
const MAX_ASSET_BYTES = 2 * 1024 ** 3;
/** An asset's parts (uploaded in parts): each at most this, every one but the last this size. */
const ASSET_PART_BYTES = 64 * 1024 ** 2;
/** Part numbers run from 1 to this (R2's and S3's). */
const MAX_ASSET_PARTS = 10_000;
/** An `uploading` asset older than this is an upload that died: a reserve of its name replaces it. */
const STALE_UPLOAD_MS = 3600_000;
/** At most this many releases a page. */
const MAX_RELEASES_PAGE = 100;

interface ReleaseRef extends Repo.Ref {
  readonly releaseId: number;
}

interface ReleaseDef extends ReleaseRef {
  readonly tag: string;
  /** The branch, tag or commit the tag is created from, when the tag doesn't exist yet. */
  readonly target: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly draft: boolean;
  readonly prerelease: boolean;
}

interface ReleaseVal extends ReleaseDef, Repo.Versioned {
  readonly author: Repo.Actor;
  /** Its uploaded assets, by id, at most LISTED_ASSETS; to a caller who may write, its uploading ones too. */
  readonly assets: readonly AssetVal[];
  readonly createdAt: Repo.Millis;
  /** Null for a draft. */
  readonly publishedAt: Repo.Millis | null;
  /** Its writer asked that it never be the latest (make_latest "false"). */
  readonly neverLatest: boolean;
}

interface AssetRef extends Repo.Ref {
  readonly assetId: number;
}

interface AssetVal extends AssetRef {
  readonly releaseId: number;
  readonly name: string;
  readonly label: string | null;
  readonly contentType: string;
  readonly bytes: number;
  /** `uploading` until its bytes are complete; only `uploaded` is listed or downloadable. */
  readonly state: "uploading" | "uploaded";
  readonly uploader: Repo.Actor;
  readonly downloads: number;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/**
 * GitHub's make_latest: "true" makes the release the latest until a later one is published, "false"
 * keeps it from being the latest, "legacy" leaves it to when each was published.
 */
const MAKE_LATEST = ["true", "false", "legacy"] as const;
type MakeLatest = (typeof MAKE_LATEST)[number];

/** `GET /releases`: a page, and which release is the latest (null: none), on this page or not. */
interface ReleaseList extends Repo.Page<ReleaseVal> {
  readonly latest: number | null;
}

/** `POST /releases`. */
interface ReleaseCreate {
  readonly tag: string;
  /** A branch, a tag, either's full ref name, or a commit's 40-hex id; the default branch when absent. */
  readonly target?: string | undefined;
  readonly name?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
  readonly makeLatest?: MakeLatest | undefined;
}

/** `PATCH /releases/:releaseId`: the fields given change. */
interface ReleasePatch {
  readonly tag?: string | undefined;
  readonly target?: string | undefined;
  readonly name?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
  readonly makeLatest?: MakeLatest | undefined;
  /**
   * What a field held when its editor opened it. The edit is refused (409) when it holds something
   * else now, unless that's what the edit asks for; absent, it's written over whatever is there.
   */
  readonly tagWas?: string | undefined;
  readonly targetWas?: string | undefined;
  readonly nameWas?: string | null | undefined;
  readonly bodyWas?: string | null | undefined;
}

/** `GET /releases?before=&limit=`: newest first, by id. */
interface ReleaseListQuery {
  /** Releases with a smaller id than this; the first page when absent. */
  readonly before?: number | undefined;
  readonly limit?: number | undefined;
  /** Releases to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
}

/** `PATCH /releases/assets/:assetId`. */
interface AssetPatch {
  readonly name?: string | undefined;
  /** null clears it. */
  readonly label?: string | null | undefined;
}

/** `POST /releases/:releaseId/assets/reserve` (RepoService only): an upload about to start. */
interface AssetReserve {
  readonly name: string;
  readonly label?: string | undefined;
  readonly contentType: string;
  readonly bytes: number;
}

/** What reserving answers: the `uploading` asset, and the R2 key RepoService writes its bytes to. */
interface AssetReserved {
  readonly asset: AssetVal;
  readonly key: string;
}

/** `POST /releases/assets/:assetId/complete` (RepoService only): the bytes R2 holds. */
interface AssetComplete {
  readonly bytes: number;
}

/** What `POST /releases/:releaseId/assets/uploads` answers: the `uploading` asset, and its parts' size. */
interface AssetBegun {
  readonly asset: AssetVal;
  readonly partSize: number;
}

/**
 * What `POST /releases/assets/:assetId/parts` answers (RepoService only): where a part of the
 * caller's upload goes, its R2 key and multipart upload id.
 */
interface AssetPartTarget {
  readonly key: string;
  readonly uploadId: string;
}

/** A part R2 stored: its number and ETag, as a complete lists it. */
interface AssetPart {
  readonly partNumber: number;
  readonly etag: string;
}

/** `POST /releases/assets/:assetId/parts/complete`: the upload's parts, each once. */
interface AssetParts {
  readonly parts: readonly AssetPart[];
}

/** What `POST /releases/assets/:assetId/download` answers (RepoService only): where the bytes are. */
interface AssetDownload {
  readonly key: string;
  readonly name: string;
  readonly contentType: string;
  readonly bytes: number;
}

/** RepoService's upload: the asset's metadata (the bytes are the request's body). */
interface AssetUploadMeta {
  readonly name: string;
  readonly label?: string | undefined;
  readonly contentType: string;
  readonly bytes: number;
}

/** Which release: by id, by tag, or the latest published. */
type ReleaseWhich =
  | { readonly kind: "id"; readonly releaseId: number }
  | { readonly kind: "tag"; readonly tag: string }
  | { readonly kind: "latest" };

/** `GET /releases/tags?tag=…`: a tag's published release, as a tags page names it. */
interface ReleaseOfTag {
  readonly tag: string;
  readonly releaseId: number;
  readonly name: string | null;
  readonly prerelease: boolean;
}

/** The most tags one `GET /releases/tags` asks about: a tags page's most. */
const MAX_TAGS_ASKED = 100;

/** The R2 key of an asset's bytes. */
function assetKey(repoId: number, assetId: number): string {
  return "releases/" + String(repoId) + "/" + String(assetId);
}

export type {
  ReleaseRef as Ref,
  ReleaseDef as Def,
  ReleaseVal as Val,
  AssetRef,
  AssetVal,
  AssetPatch,
  ReleaseCreate as Create,
  ReleasePatch as Patch,
  ReleaseListQuery as ListQuery,
  ReleaseList as List,
  MakeLatest,
  AssetReserve,
  AssetReserved,
  AssetComplete,
  AssetDownload,
  AssetUploadMeta,
  AssetBegun,
  AssetPartTarget,
  AssetPart,
  AssetParts,
  ReleaseWhich as Which,
  ReleaseOfTag as OfTag,
};
export {
  MAKE_LATEST,
  MAX_ASSETS,
  MAX_TAGS_ASKED,
  LISTED_ASSETS,
  MAX_ASSET_BYTES,
  ASSET_PART_BYTES,
  MAX_ASSET_PARTS,
  MAX_RELEASES_PAGE,
  STALE_UPLOAD_MS,
  assetKey,
};
