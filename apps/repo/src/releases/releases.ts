// The releases aspect's types: releases and their assets (bytes in R2, streamed by RepoService
// under a Repo grant, never through the DO). Tables: releases, release_assets.
import type * as Repo from "../repo/repo.ts";

interface ReleaseRef extends Repo.Ref {
  readonly releaseId: number;
}

interface ReleaseDef extends ReleaseRef {
  readonly tag: string;
  /** The branch or commit the tag is created from, when the tag doesn't exist yet. */
  readonly target: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly draft: boolean;
  readonly prerelease: boolean;
}

interface ReleaseVal extends ReleaseDef, Repo.Versioned {
  readonly author: Repo.Actor;
  readonly assets: readonly AssetVal[];
  readonly createdAt: Repo.Millis;
  readonly publishedAt: Repo.Millis | null;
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
  /** `uploading` until its bytes are complete; only `uploaded` is downloadable. */
  readonly state: "uploading" | "uploaded";
  readonly uploader: Repo.Actor;
  readonly downloads: number;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/** POST /releases. */
interface ReleaseCreate {
  readonly tag: string;
  readonly target?: string | undefined;
  readonly name?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
}

/** PATCH /releases/:id. */
interface ReleasePatch {
  readonly tag?: string | undefined;
  readonly target?: string | undefined;
  readonly name?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
}

/** POST /releases/:id/assets: reserve an upload. */
interface AssetReserve {
  readonly name: string;
  readonly label?: string | undefined;
  readonly contentType: string;
  readonly bytes: number;
}

/** What reserving answers: the asset, and the grant RepoService's stream takes. */
interface AssetUpload {
  readonly asset: AssetVal;
  /** PUT the bytes here (RepoService), with `grant` as the bearer. */
  readonly uploadPath: string;
  readonly grant: string;
}

/** Which release: by id, by tag, or the latest published. */
type ReleaseWhich =
  | { readonly kind: "id"; readonly releaseId: number }
  | { readonly kind: "tag"; readonly tag: string }
  | { readonly kind: "latest" };

export type {
  ReleaseRef as Ref,
  ReleaseDef as Def,
  ReleaseVal as Val,
  AssetRef,
  AssetVal,
  ReleaseCreate as Create,
  ReleasePatch as Patch,
  AssetReserve,
  AssetUpload,
  ReleaseWhich as Which,
};
