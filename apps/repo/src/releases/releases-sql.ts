// The releases and release_assets tables. A release's value carries its uploaded assets (at most
// LISTED_ASSETS each), and to a caller who may write its uploading ones too, read for a whole page
// in one query. Every write to a release or its assets
// bumps the release's version.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/releases/0001-releases.sql";
import migration0002 from "../../migrations/releases/0002-latest.sql";
import migration0003 from "../../migrations/releases/0003-parts.sql";
import migration0004 from "../../migrations/releases/0004-roots-log.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Repo from "../repo/repo.ts";
import type * as Releases from "./releases.ts";
import { LISTED_ASSETS } from "./releases.ts";

const releasesMigrations: readonly Migration[] = [
  { aspect: "releases", version: 1, name: "releases", sql: migration0001 },
  { aspect: "releases", version: 2, name: "latest", sql: migration0002 },
  { aspect: "releases", version: 3, name: "parts", sql: migration0003 },
  { aspect: "releases", version: 4, name: "roots-log", sql: migration0004 },
];

type ReleaseRow = {
  readonly releaseId: number;
  readonly repoId: number;
  readonly tag: string;
  readonly target: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly draft: number;
  readonly prerelease: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly version: number;
  readonly createdAt: number;
  readonly publishedAt: number | null;
  readonly latestAt: number | null;
};

type AssetRow = {
  readonly assetId: number;
  readonly repoId: number;
  readonly releaseId: number;
  readonly name: string;
  readonly label: string | null;
  readonly contentType: string;
  readonly bytes: number;
  readonly state: "uploading" | "uploaded";
  readonly uploaderId: number;
  readonly uploaderOwnerId: number | null;
  readonly downloads: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const RELEASE_COLUMNS =
  "release_id AS releaseId, repo_id AS repoId, tag, target, name, body, draft, prerelease, " +
  "author_id AS authorId, author_owner_id AS authorOwnerId, version, " +
  "created_at AS createdAt, published_at AS publishedAt, latest_at AS latestAt";

const ASSET_COLUMNS =
  "asset_id AS assetId, repo_id AS repoId, release_id AS releaseId, name, label, " +
  "content_type AS contentType, bytes, state, uploader_id AS uploaderId, " +
  "uploader_owner_id AS uploaderOwnerId, downloads, created_at AS createdAt, updated_at AS updatedAt";

function fromAssetRow(r: AssetRow): Releases.AssetVal {
  return {
    repoId: r.repoId,
    assetId: r.assetId,
    releaseId: r.releaseId,
    name: r.name,
    label: r.label,
    contentType: r.contentType,
    bytes: r.bytes,
    state: r.state,
    uploader: { accountId: r.uploaderId, ownerId: r.uploaderOwnerId },
    downloads: r.downloads,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function fromReleaseRow(
  r: ReleaseRow,
  assets: readonly Releases.AssetVal[],
): Releases.Val {
  return {
    repoId: r.repoId,
    releaseId: r.releaseId,
    tag: r.tag,
    target: r.target,
    name: r.name,
    body: r.body,
    draft: r.draft !== 0,
    prerelease: r.prerelease !== 0,
    version: String(r.version),
    author: { accountId: r.authorId, ownerId: r.authorOwnerId },
    assets,
    createdAt: r.createdAt,
    publishedAt: r.publishedAt,
    neverLatest: r.latestAt === -1,
  };
}

/**
 * The assets of `releaseIds`, at most LISTED_ASSETS each, by id: the uploaded ones, and the
 * uploading ones too when `uploading` (the caller may write).
 */
function listAssetsOf(
  sql: SqlStorage,
  releaseIds: readonly number[],
  uploading: boolean,
): Releases.AssetVal[] {
  if (releaseIds.length === 0) return [];
  return sql
    .exec<AssetRow>(
      "SELECT " +
        ASSET_COLUMNS +
        " FROM (SELECT asset_id, repo_id, release_id, name, label, content_type, bytes, state, " +
        "uploader_id, uploader_owner_id, downloads, created_at, updated_at, " +
        "ROW_NUMBER() OVER (PARTITION BY release_id ORDER BY asset_id) AS n " +
        "FROM release_assets WHERE (state = 'uploaded' OR ? = 1) AND release_id IN (" +
        releaseIds.map(() => "?").join(", ") +
        ")) WHERE n <= ? ORDER BY release_id, asset_id",
      uploading ? 1 : 0,
      ...releaseIds,
      LISTED_ASSETS,
    )
    .toArray()
    .map(fromAssetRow);
}

/** Each row as its value, with its assets (one query for them all; uploading ones when `uploading`). */
function withAssets(
  sql: SqlStorage,
  rows: readonly ReleaseRow[],
  uploading: boolean,
): Releases.Val[] {
  const assets = listAssetsOf(
    sql,
    rows.map((r) => r.releaseId),
    uploading,
  );
  return rows.map((r) =>
    fromReleaseRow(
      r,
      assets.filter((a) => a.releaseId === r.releaseId),
    ),
  );
}

function selectReleaseRow(
  sql: SqlStorage,
  releaseId: number,
): ReleaseRow | undefined {
  return sql
    .exec<ReleaseRow>(
      "SELECT " + RELEASE_COLUMNS + " FROM releases WHERE release_id = ?",
      releaseId,
    )
    .toArray()[0];
}

function selectReleaseRowByTag(
  sql: SqlStorage,
  tag: string,
): ReleaseRow | undefined {
  return sql
    .exec<ReleaseRow>(
      "SELECT " + RELEASE_COLUMNS + " FROM releases WHERE tag = ?",
      tag,
    )
    .toArray()[0];
}

/** The published releases of `tags` (at most MAX_TAGS_ASKED, each by the unique tag index). */
function selectOfTags(
  sql: SqlStorage,
  tags: readonly string[],
): Releases.OfTag[] {
  return sql
    .exec<{
      readonly tag: string;
      readonly releaseId: number;
      readonly name: string | null;
      readonly prerelease: number;
    }>(
      "SELECT tag, release_id AS releaseId, name, prerelease FROM releases " +
        "WHERE draft = 0 AND tag IN (SELECT value FROM json_each(?))",
      JSON.stringify(tags),
    )
    .toArray()
    .map((r) => ({ ...r, prerelease: r.prerelease !== 0 }));
}

/**
 * The latest release: of those published that aren't a draft, a prerelease or kept from it, the one
 * most recently published or made the latest.
 */
function selectLatestRow(sql: SqlStorage): ReleaseRow | undefined {
  return sql
    .exec<ReleaseRow>(
      "SELECT " +
        RELEASE_COLUMNS +
        " FROM releases WHERE draft = 0 AND prerelease = 0 AND latest_at IS NOT -1 " +
        "ORDER BY MAX(published_at, COALESCE(latest_at, 0)) DESC, release_id DESC LIMIT 1",
    )
    .toArray()[0];
}

/**
 * A release by `which`, with its assets (uploading ones when `uploading`); undefined when there's
 * none. Drafts included.
 */
function selectRelease(
  sql: SqlStorage,
  which: Releases.Which,
  uploading: boolean,
): Releases.Val | undefined {
  const row =
    which.kind === "id"
      ? selectReleaseRow(sql, which.releaseId)
      : which.kind === "tag"
        ? selectReleaseRowByTag(sql, which.tag)
        : selectLatestRow(sql);
  return row === undefined ? undefined : withAssets(sql, [row], uploading)[0];
}

interface ReleasePageQuery {
  readonly before: number | undefined;
  readonly limit: number;
  readonly skip: number;
  /** Whether drafts and uploading assets are listed (the caller may write). */
  readonly drafts: boolean;
}

/** A page of releases, newest first by id. */
function listReleases(sql: SqlStorage, q: ReleasePageQuery): Releases.Val[] {
  const rows = sql
    .exec<ReleaseRow>(
      "SELECT " +
        RELEASE_COLUMNS +
        " FROM releases WHERE release_id < ? AND (? = 1 OR draft = 0) " +
        "ORDER BY release_id DESC LIMIT ? OFFSET ?",
      q.before ?? Number.MAX_SAFE_INTEGER,
      q.drafts ? 1 : 0,
      q.limit,
      q.skip,
    )
    .toArray();
  return withAssets(sql, rows, q.drafts);
}

interface ReleaseInsert {
  readonly repoId: number;
  readonly tag: string;
  readonly target: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly author: Repo.Actor;
  readonly createdAt: number;
  readonly publishedAt: number | null;
  /** latest_at (0002-latest.sql). */
  readonly latestAt: number | null;
}

function insertRelease(sql: SqlStorage, r: ReleaseInsert): Releases.Val {
  const row = sql
    .exec<ReleaseRow>(
      "INSERT INTO releases (repo_id, tag, target, name, body, draft, prerelease, author_id, " +
        "author_owner_id, created_at, published_at, latest_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "RETURNING " +
        RELEASE_COLUMNS,
      r.repoId,
      r.tag,
      r.target,
      r.name,
      r.body,
      r.draft ? 1 : 0,
      r.prerelease ? 1 : 0,
      r.author.accountId,
      r.author.ownerId,
      r.createdAt,
      r.publishedAt,
      r.latestAt,
    )
    .one();
  return fromReleaseRow(row, []);
}

/** What a release's update writes: each field given, and its version bumped. */
interface ReleaseUpdate {
  readonly tag?: string | undefined;
  readonly target?: string | undefined;
  readonly name?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
  readonly publishedAt?: number | null | undefined;
  /** latest_at (0002-latest.sql). */
  readonly latestAt?: number | null | undefined;
}

/** Update a release (bumping its version, even with nothing else); undefined when it's gone. */
function updateRelease(
  sql: SqlStorage,
  releaseId: number,
  u: ReleaseUpdate,
): Releases.Val | undefined {
  const columns: string[] = ["version = version + 1"];
  const values: (string | number | null)[] = [];
  if (u.tag !== undefined) {
    columns.push("tag = ?");
    values.push(u.tag);
  }
  if (u.target !== undefined) {
    columns.push("target = ?");
    values.push(u.target);
  }
  if (u.name !== undefined) {
    columns.push("name = ?");
    values.push(u.name);
  }
  if (u.body !== undefined) {
    columns.push("body = ?");
    values.push(u.body);
  }
  if (u.draft !== undefined) {
    columns.push("draft = ?");
    values.push(u.draft ? 1 : 0);
  }
  if (u.prerelease !== undefined) {
    columns.push("prerelease = ?");
    values.push(u.prerelease ? 1 : 0);
  }
  if (u.publishedAt !== undefined) {
    columns.push("published_at = ?");
    values.push(u.publishedAt);
  }
  if (u.latestAt !== undefined) {
    columns.push("latest_at = ?");
    values.push(u.latestAt);
  }
  const row = sql
    .exec<ReleaseRow>(
      "UPDATE releases SET " +
        columns.join(", ") +
        " WHERE release_id = ? RETURNING " +
        RELEASE_COLUMNS,
      ...values,
      releaseId,
    )
    .toArray()[0];
  // Only a writer updates, so its answer has the uploading assets too.
  return row === undefined ? undefined : withAssets(sql, [row], true)[0];
}

/**
 * Delete a release and every asset row it has: the release, its assets' R2 keys' ids, and their
 * bytes (every row's, uploading or not: each row's bytes are counted while it exists).
 */
function deleteRelease(
  sql: SqlStorage,
  releaseId: number,
):
  | {
      readonly release: ReleaseRow;
      readonly assetIds: number[];
      readonly bytes: number;
    }
  | undefined {
  const rows = sql
    .exec<{ assetId: number; bytes: number }>(
      "DELETE FROM release_assets WHERE release_id = ? RETURNING asset_id AS assetId, bytes",
      releaseId,
    )
    .toArray();
  const assetIds = rows.map((r) => r.assetId);
  const bytes = rows.reduce((n, r) => n + r.bytes, 0);
  const release = sql
    .exec<ReleaseRow>(
      "DELETE FROM releases WHERE release_id = ? RETURNING " + RELEASE_COLUMNS,
      releaseId,
    )
    .toArray()[0];
  return release === undefined ? undefined : { release, assetIds, bytes };
}

function selectAsset(
  sql: SqlStorage,
  assetId: number,
): Releases.AssetVal | undefined {
  const row = sql
    .exec<AssetRow>(
      "SELECT " + ASSET_COLUMNS + " FROM release_assets WHERE asset_id = ?",
      assetId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromAssetRow(row);
}

function selectAssetByName(
  sql: SqlStorage,
  releaseId: number,
  name: string,
): Releases.AssetVal | undefined {
  const row = sql
    .exec<AssetRow>(
      "SELECT " +
        ASSET_COLUMNS +
        " FROM release_assets WHERE release_id = ? AND name = ?",
      releaseId,
      name,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromAssetRow(row);
}

/** How many assets a release has, uploading ones included. */
function countAssets(sql: SqlStorage, releaseId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM release_assets WHERE release_id = ?",
      releaseId,
    )
    .one().n;
}

interface AssetInsert {
  readonly repoId: number;
  readonly releaseId: number;
  readonly name: string;
  readonly label: string | null;
  readonly contentType: string;
  readonly bytes: number;
  readonly uploader: Repo.Actor;
  readonly now: number;
}

/** A new `uploading` asset. */
function insertAsset(sql: SqlStorage, a: AssetInsert): Releases.AssetVal {
  return fromAssetRow(
    sql
      .exec<AssetRow>(
        "INSERT INTO release_assets (repo_id, release_id, name, label, content_type, bytes, state, " +
          "uploader_id, uploader_owner_id, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?, ?) RETURNING " +
          ASSET_COLUMNS,
        a.repoId,
        a.releaseId,
        a.name,
        a.label,
        a.contentType,
        a.bytes,
        a.uploader.accountId,
        a.uploader.ownerId,
        a.now,
        a.now,
      )
      .one(),
  );
}

/** What an asset's update writes: each field given. */
interface AssetUpdate {
  readonly name?: string | undefined;
  readonly label?: string | null | undefined;
  readonly state?: "uploaded" | undefined;
  /** Count one download. */
  readonly downloaded?: boolean | undefined;
}

/** Update an asset and bump its release's version; undefined when it's gone. */
function updateAsset(
  sql: SqlStorage,
  assetId: number,
  u: AssetUpdate,
  now: number,
): Releases.AssetVal | undefined {
  const columns: string[] = ["updated_at = ?"];
  const values: (string | number | null)[] = [now];
  if (u.name !== undefined) {
    columns.push("name = ?");
    values.push(u.name);
  }
  if (u.label !== undefined) {
    columns.push("label = ?");
    values.push(u.label);
  }
  if (u.state !== undefined) {
    columns.push("state = ?");
    values.push(u.state);
  }
  if (u.downloaded === true) columns.push("downloads = downloads + 1");
  const row = sql
    .exec<AssetRow>(
      "UPDATE release_assets SET " +
        columns.join(", ") +
        " WHERE asset_id = ? RETURNING " +
        ASSET_COLUMNS,
      ...values,
      assetId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  bumpRelease(sql, row.releaseId);
  return fromAssetRow(row);
}

/** Delete an asset and bump its release's version. */
function deleteAsset(
  sql: SqlStorage,
  assetId: number,
): Releases.AssetVal | undefined {
  const row = sql
    .exec<AssetRow>(
      "DELETE FROM release_assets WHERE asset_id = ? RETURNING " +
        ASSET_COLUMNS,
      assetId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  bumpRelease(sql, row.releaseId);
  return fromAssetRow(row);
}

/**
 * An asset's R2 multipart upload id (0003-parts.sql): null for one uploaded in a single request,
 * undefined when the asset is gone.
 */
function selectUploadId(
  sql: SqlStorage,
  assetId: number,
): string | null | undefined {
  return sql
    .exec<{ uploadId: string | null }>(
      "SELECT upload_id AS uploadId FROM release_assets WHERE asset_id = ?",
      assetId,
    )
    .toArray()[0]?.uploadId;
}

/** Record an uploading asset's R2 multipart upload id; false when the asset is gone. */
function updateUploadId(
  sql: SqlStorage,
  assetId: number,
  uploadId: string,
): boolean {
  return (
    sql
      .exec(
        "UPDATE release_assets SET upload_id = ? WHERE asset_id = ? AND state = 'uploading' " +
          "RETURNING asset_id",
        uploadId,
        assetId,
      )
      .toArray().length > 0
  );
}

/** Bump a release's version: its assets changed. */
function bumpRelease(sql: SqlStorage, releaseId: number): void {
  sql
    .exec(
      "UPDATE releases SET version = version + 1 WHERE release_id = ? RETURNING release_id",
      releaseId,
    )
    .toArray();
}

/** A branch whose tip is `oid`, if any (refs/heads/ only, by the name index's range). */
function branchAt(sql: SqlStorage, oid: Repo.Oid): string | undefined {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM refs WHERE name >= 'refs/heads/' AND name < 'refs/heads0' AND oid = ? LIMIT 1",
      oid,
    )
    .toArray()[0]?.name;
}

/**
 * What draft releases keep reachable (reclaim's roots, packs/reclaim-ops.ts): a draft's tag isn't
 * made until it's published, so a target given as a commit id pins that commit until then. A
 * branch name is covered by the branch (reclaim keeps only 40-hex values). A SELECT of `oid` that
 * reclaim runs inside its own SQL.
 */
const ROOTS: readonly string[] = [
  "SELECT rowid AS k, target AS oid FROM releases WHERE draft = 1",
];

export type {
  ReleaseRow as Row,
  AssetRow,
  ReleaseInsert as Insert,
  ReleaseUpdate as Update,
  ReleasePageQuery as PageQuery,
  AssetInsert,
  AssetUpdate,
};
export {
  ROOTS,
  releasesMigrations as migrations,
  selectRelease as select,
  selectReleaseRow as selectRow,
  selectReleaseRowByTag as selectRowByTag,
  selectOfTags as ofTags,
  listReleases as list,
  selectLatestRow,
  insertRelease as insert,
  updateRelease as update,
  deleteRelease as remove,
  selectAsset,
  selectAssetByName,
  countAssets,
  insertAsset,
  updateAsset,
  deleteAsset,
  selectUploadId,
  updateUploadId,
  bumpRelease as bump,
  branchAt,
  listAssetsOf,
};
