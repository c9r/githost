// Releases and their assets (docs/api/repositories.md "Releases"): GitHub's
// `/repos/:owner/:repo/releases…`. The Repo object holds them and decides who may (contents:read;
// drafts and every write, contents:write); rest resolves the names and shapes Repo's values as
// GitHub's. An asset's bytes go through the repo Worker's RepoService, never through rest: api
// passes the stream to the upload function it's given (repo's service client), as RepoCreate is.

import { repoByName, type DirectoryRepo } from "@githost/directory/read";
import type { Shaping } from "@githost/github-shapes/people";
import { assetShape, releaseShape } from "@githost/github-shapes/releases";
import type { Account } from "@githost/github-shapes/users";
import {
  createRelease as createReleaseAt,
  deleteAsset as deleteAssetAt,
  deleteRelease as deleteReleaseAt,
  getAsset as getAssetAt,
  getRelease as getReleaseAt,
  listReleases as listReleasesAt,
  updateAsset as updateAssetAt,
  updateRelease as updateReleaseAt,
} from "@githost/repo/releases-client";
import type { CodeActions } from "@githost/engine/contract";
import { codeClient } from "@githost/repo/code-client";
import { linkFacts } from "@githost/repo/issues-client";
import type * as Releases from "@githost/repo/releases";
import { BOUNDS as BODIES, bodiesHtml } from "./bodies.ts";
import { flag, invalid, oneOf, text, type Body } from "./body.ts";
import { answered } from "./code.ts";
import type { Deps } from "./deps.ts";
import { namesOf, notFound, credentialed, type Names } from "./names.ts";
import {
  cursorOf,
  idKeyOf,
  spanOf,
  type Page,
  type PageQuery,
} from "./page.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  listReleases: 3 + BODIES.bodiesHtml,
  getRelease: 3 + BODIES.bodiesHtml,
  createRelease: 3,
  updateRelease: 3,
  deleteRelease: 2,
  listAssets: 3,
  getAsset: 4,
  updateAsset: 4,
  deleteAsset: 2,
  uploadAsset: 4,
} as const;

export type { Body } from "./body.ts";

/**
 * Upload an asset's bytes: repo's RepoService `POST /repos/:repoId/releases/:releaseId/assets`,
 * one subrequest, which reserves, streams to R2 and completes. api passes its service client.
 */
export type AssetUpload = (
  repoId: number,
  releaseId: number,
  asset: {
    readonly name: string;
    readonly label: string | undefined;
    readonly contentType: string;
    readonly bytes: number;
  },
  body: ReadableStream<Uint8Array>,
) => Promise<Releases.AssetVal>;

/** GitHub's make_latest. */
const MAKE_LATEST = ["true", "false", "legacy"] as const;

/** Which release a read names: GitHub's three ways in. */
export type Which =
  | { readonly kind: "id"; readonly releaseId: number }
  | { readonly kind: "tag"; readonly tag: string }
  | { readonly kind: "latest" };

async function repoNamed(
  deps: Deps,
  owner: string,
  name: string,
): Promise<DirectoryRepo> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return d;
}

function shapingOf(deps: Deps, d: DirectoryRepo, names: Names): Shaping {
  return {
    origin: deps.origin,
    repo: { id: d.id, owner: d.owner, name: d.name },
    people: (id: number): Account =>
      names.accounts.get(id) ?? { id, login: "ghost", type: "User" },
  };
}

/** Everyone a release names: its author, and each asset's uploader. */
const peopleOf = (r: Releases.Val): number[] => [
  r.author.accountId,
  ...r.assets.map((a) => a.uploader.accountId),
];

/** A release, with its notes as HTML when they were asked for and one render could answer them. */
type Release = ReturnType<typeof releaseShape> & {
  readonly body_html?: string;
};

/**
 * Releases shaped, with `html` each one's notes rendered too (`body_html`, GitHub's
 * `Accept: …html+json`): at most 3 calls more for them all, and none when none has notes.
 */
async function withNotes(
  deps: Deps,
  d: DirectoryRepo,
  releases: readonly Releases.Val[],
  shaped: readonly ReturnType<typeof releaseShape>[],
  html: boolean,
): Promise<Release[]> {
  if (!html) return [...shaped];
  const full = d.owner + "/" + d.name;
  const notes = await bodiesHtml(
    {
      directory: deps.directory,
      linkFacts: (numbers) => linkFacts(deps.collab, d.id, numbers),
      markdown: async (params) =>
        answered<CodeActions["markdown"]["answer"]>(
          await codeClient.read(await deps.code(), {
            repo: { owner: d.owner, name: d.name },
            action: "markdown",
            params,
          }),
        ),
    },
    { full },
    releases.map((r) => r.body),
  );
  return shaped.map((r, i) => {
    const body_html = notes[i];
    return body_html === undefined ? r : { ...r, body_html };
  });
}

async function shapeOne(deps: Deps, d: DirectoryRepo, r: Releases.Val) {
  const names = await namesOf(deps, [], peopleOf(r));
  return releaseShape(shapingOf(deps, d, names), r);
}

/** A nullable string field: absent is undefined, null clears. */
function nullableText(b: Body, key: string): string | null | undefined {
  if (b[key] === null) return null;
  return text(b, key);
}

/**
 * `GET /repos/:owner/:repo/releases`: newest first (drafts only to writers), Link's next on the
 * id; with `html`, each one's notes as `body_html`. Calls: the repository (1), the Repo's page (1),
 * the people (1), and the notes' (≤3) when asked.
 */
export async function listReleases(
  deps: Deps,
  owner: string,
  name: string,
  q: PageQuery,
  html = false,
): Promise<Page<Release>> {
  const { limit, skip } = spanOf(q);
  const before = idKeyOf(q);
  const d = await repoNamed(deps, owner, name);
  const page = await listReleasesAt(deps.collab, d.id, {
    before: before === 0 ? undefined : before,
    limit,
    skip,
  });
  const names = await namesOf(deps, [], page.items.flatMap(peopleOf));
  const s = shapingOf(deps, d, names);
  const next = page.next === null ? NaN : Number(page.next);
  return {
    items: await withNotes(
      deps,
      d,
      page.items,
      page.items.map((r) => releaseShape(s, r)),
      html,
    ),
    next: Number.isSafeInteger(next) ? cursorOf("id", next) : null,
  };
}

/**
 * `GET /repos/:owner/:repo/releases/:id`, `/releases/tags/:tag` and `/releases/latest`. Calls: the
 * repository (1), the Repo (1), the people (1), and with `html` its notes' (≤3).
 */
export async function getRelease(
  deps: Deps,
  owner: string,
  name: string,
  which: Which,
  html = false,
): Promise<Release> {
  const d = await repoNamed(deps, owner, name);
  const r = await getReleaseAt(deps.collab, d.id, which);
  const shaped = await shapeOne(deps, d, r);
  return (await withNotes(deps, d, [r], [shaped], html))[0] ?? shaped;
}

/**
 * `POST /repos/:owner/:repo/releases {tag_name, target_commitish?, name?, body?, draft?,
 * prerelease?, make_latest?}`: 201. The tag is made at the target when it doesn't exist (the Repo's ref write).
 * GitHub's generate_release_notes and discussion_category_name are refused. Calls: 3.
 */
export async function createRelease(
  deps: Deps,
  owner: string,
  name: string,
  b: Body,
) {
  credentialed(deps);
  const tag = text(b, "tag_name");
  if (tag === undefined || tag === "") throw invalid("tag_name is required");
  if (b["generate_release_notes"] === true)
    throw invalid("generate_release_notes isn't supported");
  if (b["discussion_category_name"] !== undefined)
    throw invalid("discussions aren't supported");
  const d = await repoNamed(deps, owner, name);
  const made = await createReleaseAt(deps.collab, d.id, {
    tag,
    target: text(b, "target_commitish"),
    name: nullableText(b, "name"),
    body: nullableText(b, "body"),
    draft: flag(b, "draft"),
    prerelease: flag(b, "prerelease"),
    makeLatest: oneOf(b, "make_latest", MAKE_LATEST),
  });
  return await shapeOne(deps, d, made);
}

/** `PATCH /repos/:owner/:repo/releases/:id`: the fields given change. Calls: 3. */
export async function updateRelease(
  deps: Deps,
  owner: string,
  name: string,
  releaseId: number,
  b: Body,
) {
  credentialed(deps);
  const tag = text(b, "tag_name");
  if (tag === "") throw invalid("tag_name can't be empty");
  const d = await repoNamed(deps, owner, name);
  const changed = await updateReleaseAt(deps.collab, d.id, releaseId, {
    tag,
    target: text(b, "target_commitish"),
    name: nullableText(b, "name"),
    body: nullableText(b, "body"),
    draft: flag(b, "draft"),
    prerelease: flag(b, "prerelease"),
    makeLatest: oneOf(b, "make_latest", MAKE_LATEST),
  });
  return await shapeOne(deps, d, changed);
}

/** `DELETE /repos/:owner/:repo/releases/:id`: 204; its tag stays, as GitHub's does. Calls: 2. */
export async function deleteRelease(
  deps: Deps,
  owner: string,
  name: string,
  releaseId: number,
): Promise<void> {
  credentialed(deps);
  const d = await repoNamed(deps, owner, name);
  await deleteReleaseAt(deps.collab, d.id, releaseId);
}

/**
 * `GET /repos/:owner/:repo/releases/:id/assets`: the release's uploaded assets (at most 1000, as
 * the Repo keeps them; one page). Calls: the repository (1), the release (1), the people (1).
 */
export async function listAssets(
  deps: Deps,
  owner: string,
  name: string,
  releaseId: number,
) {
  const d = await repoNamed(deps, owner, name);
  const r = await getReleaseAt(deps.collab, d.id, { kind: "id", releaseId });
  const uploaded = r.assets.filter((a) => a.state === "uploaded");
  const names = await namesOf(
    deps,
    [],
    uploaded.map((a) => a.uploader.accountId),
  );
  const s = shapingOf(deps, d, names);
  return uploaded.map((a) => assetShape(s, a, r.tag));
}

/** An asset shaped with its release's tag (for its download URL): the asset (1), its release (1), the people (1). */
async function shapeAsset(deps: Deps, d: DirectoryRepo, a: Releases.AssetVal) {
  const r = await getReleaseAt(deps.collab, d.id, {
    kind: "id",
    releaseId: a.releaseId,
  });
  const names = await namesOf(deps, [], [a.uploader.accountId]);
  return assetShape(shapingOf(deps, d, names), a, r.tag);
}

/** `GET /repos/:owner/:repo/releases/assets/:id`: the asset's JSON. Calls: 4. */
export async function getAsset(
  deps: Deps,
  owner: string,
  name: string,
  assetId: number,
) {
  const d = await repoNamed(deps, owner, name);
  return await shapeAsset(
    deps,
    d,
    await getAssetAt(deps.collab, d.id, assetId),
  );
}

/** `PATCH /repos/:owner/:repo/releases/assets/:id {name?, label?}`. Calls: 4. */
export async function updateAsset(
  deps: Deps,
  owner: string,
  name: string,
  assetId: number,
  b: Body,
) {
  credentialed(deps);
  const newName = text(b, "name");
  if (newName === "") throw invalid("name can't be empty");
  const d = await repoNamed(deps, owner, name);
  const changed = await updateAssetAt(deps.collab, d.id, assetId, {
    name: newName,
    label: text(b, "label"),
  });
  return await shapeAsset(deps, d, changed);
}

/** `DELETE /repos/:owner/:repo/releases/assets/:id`: 204. Calls: 2. */
export async function deleteAsset(
  deps: Deps,
  owner: string,
  name: string,
  assetId: number,
): Promise<void> {
  credentialed(deps);
  const d = await repoNamed(deps, owner, name);
  await deleteAssetAt(deps.collab, d.id, assetId);
}

/** At most this many bytes an asset: GitHub's 2 GiB. */
export const MAX_ASSET_BYTES = 2 * 1024 ** 3;

/**
 * GitHub's upload (`POST {upload_url}?name=&label=`, the body the bytes): 201 with the asset.
 * Content-Length is required (411 is api's), and within 1 byte to 2 GiB. Calls: the repository
 * (1), RepoService's upload (1), the release's tag for the download URL (1), the uploader's name (1).
 */
export async function uploadAsset(
  deps: Deps,
  upload: AssetUpload,
  owner: string,
  name: string,
  releaseId: number,
  asset: {
    readonly name: string | undefined;
    readonly label: string | undefined;
    readonly contentType: string;
    readonly bytes: number;
  },
  body: ReadableStream<Uint8Array>,
) {
  credentialed(deps);
  if (asset.name === undefined || asset.name === "")
    throw invalid("name is required");
  if (
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes < 1 ||
    asset.bytes > MAX_ASSET_BYTES
  )
    throw invalid("an asset is 1 byte to 2 GiB");
  const d = await repoNamed(deps, owner, name);
  const made = await upload(
    d.id,
    releaseId,
    {
      name: asset.name,
      label: asset.label,
      contentType: asset.contentType,
      bytes: asset.bytes,
    },
    body,
  );
  return await shapeAsset(deps, d, made);
}
