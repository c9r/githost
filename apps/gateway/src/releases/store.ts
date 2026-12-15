// Releases and their assets, stored in the Repo DO (code-releases). The Repo class calls these
// from inside its own transactions, so a release change, the tag it creates and its event
// commit together (PLAN.md shared decision 5). Asset bytes live in R2 under assetKey().
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Kind } from "../directory/directory";

// Frozen: version 1 of the Repo DO's "releases" migrations (repo/schema.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
export const RELEASE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS releases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tag TEXT NOT NULL UNIQUE,
    target TEXT NOT NULL,
    name TEXT,
    body TEXT,
    draft INTEGER NOT NULL DEFAULT 0,
    prerelease INTEGER NOT NULL DEFAULT 0,
    author TEXT NOT NULL,
    author_kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    published_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS releases_latest ON releases(draft, prerelease, created_at);
  CREATE TABLE IF NOT EXISTS release_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    release INTEGER NOT NULL,
    name TEXT NOT NULL,
    label TEXT,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    upload_id TEXT,
    uploader TEXT NOT NULL,
    uploader_kind TEXT NOT NULL,
    downloads INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (release, name)
  );
`;

/** Most assets per release (GitHub's limit too); a release's assets go in one R2 batch delete. */
export const MAX_ASSETS = 1000;

/** R2 key of an asset's bytes; `repo` is the storage key (`r<id>`, RepoRef.key). */
/**
 * How long a release asset's multipart upload may stay unfinished before its repository aborts it
 * (repo/uploads.ts): a day, for a large asset over a slow link.
 */
export const RELEASE_UPLOAD_MS = 86_400_000;

export const assetKey = (repo: string, release: number, asset: number) =>
  `assets/${repo}/${release}/${asset}`;

export type ReleaseRow = {
  id: number;
  tag: string;
  target: string;
  name: string | null;
  body: string | null;
  draft: number;
  prerelease: number;
  author: string;
  authorKind: Kind;
  createdAt: number;
  publishedAt: number | null;
};

export type AssetRow = {
  id: number;
  release: number;
  name: string;
  label: string | null;
  contentType: string;
  size: number;
  /** "starter" while its bytes are being uploaded, "uploaded" once readable. */
  state: "starter" | "uploaded";
  uploadId: string | null;
  uploader: string;
  uploaderKind: Kind;
  downloads: number;
  createdAt: number;
  updatedAt: number;
};

/** A release with its first ASSETS_EMBEDDED assets and how many it has (the rest: assetsPage). */
export type Release = ReleaseRow & { assets: AssetRow[]; assetsTotal: number };

/**
 * Most assets a release embeds wherever it's read (a list of 100 releases embeds 10,000 at most,
 * not 100,000); …/releases/{id}/assets pages through them all.
 */
export const ASSETS_EMBEDDED = 100;

const RCOLS = `id, tag, target, name, body, draft, prerelease, author, author_kind AS authorKind, created_at AS createdAt, published_at AS publishedAt`;
const ACOLS = `id, release, name, label, content_type AS contentType, size, state, upload_id AS uploadId, uploader,
  uploader_kind AS uploaderKind, downloads, created_at AS createdAt, updated_at AS updatedAt`;

export type Which = { id: number } | { tag: string } | { latest: true };

export interface NewRelease {
  tag: string;
  target: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
}

export type ReleasePatch = Partial<NewRelease>;

export class ReleaseStore {
  constructor(private sql: SqlStorage) {}

  private withAssets(r: ReleaseRow): Release {
    return {
      ...r,
      assets: this.assetsPage(r.id, ASSETS_EMBEDDED, 0),
      assetsTotal: this.assetCount(r.id),
    };
  }

  /** A page of a release's assets, oldest first. */
  assetsPage(release: number, limit: number, offset: number): AssetRow[] {
    return this.sql
      .exec<AssetRow>(
        `SELECT ${ACOLS} FROM release_assets WHERE release = ? ORDER BY id LIMIT ? OFFSET ?`,
        release,
        limit,
        offset,
      )
      .toArray();
  }

  private withAssetsIf(r: ReleaseRow | undefined): Release | undefined {
    return r === undefined ? undefined : this.withAssets(r);
  }

  /** Newest first; drafts only when `drafts`. */
  list(drafts: boolean, limit: number, offset: number): Release[] {
    return this.sql
      .exec<ReleaseRow>(
        `SELECT ${RCOLS} FROM releases WHERE (? OR draft = 0) ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        drafts ? 1 : 0,
        limit,
        offset,
      )
      .toArray()
      .map((r) => this.withAssets(r));
  }

  /** The published releases of these tags (at most 100 asked): the Tags page's links. */
  forTags(
    tags: string[],
  ): { id: number; tag: string; name: string | null; prerelease: number }[] {
    const t = tags.slice(0, 100);
    if (t.length === 0) return [];
    return this.sql
      .exec<{
        id: number;
        tag: string;
        name: string | null;
        prerelease: number;
      }>(
        `SELECT id, tag, name, prerelease FROM releases WHERE draft = 0 AND tag IN (${t.map(() => "?").join(", ")})`,
        ...t,
      )
      .toArray();
  }

  /** By id (drafts only when `drafts`), by tag (published only unless `drafts`: ours, for writers), or the latest. */
  get(w: Which, drafts: boolean): Release | undefined {
    if ("id" in w)
      return this.withAssetsIf(
        this.sql
          .exec<ReleaseRow>(
            `SELECT ${RCOLS} FROM releases WHERE id = ? AND (? OR draft = 0)`,
            w.id,
            drafts ? 1 : 0,
          )
          .toArray()[0],
      );
    if ("tag" in w)
      return this.withAssetsIf(
        this.sql
          .exec<ReleaseRow>(
            `SELECT ${RCOLS} FROM releases WHERE tag = ? AND (? OR draft = 0)`,
            w.tag,
            drafts ? 1 : 0,
          )
          .toArray()[0],
      );
    return this.withAssetsIf(
      this.sql
        .exec<ReleaseRow>(
          `SELECT ${RCOLS} FROM releases WHERE draft = 0 AND prerelease = 0 ORDER BY created_at DESC, id DESC LIMIT 1`,
        )
        .toArray()[0],
    );
  }

  tagTaken(tag: string, except: number | undefined): boolean {
    return (
      this.sql
        .exec(
          "SELECT 1 FROM releases WHERE tag = ? AND id != ?",
          tag,
          except ?? -1,
        )
        .toArray().length > 0
    );
  }

  insert(r: NewRelease, author: string, kind: Kind, now: number): number {
    this.sql.exec(
      "INSERT INTO releases (tag, target, name, body, draft, prerelease, author, author_kind, created_at, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      r.tag,
      r.target,
      r.name,
      r.body,
      r.draft ? 1 : 0,
      r.prerelease ? 1 : 0,
      author,
      kind,
      now,
      r.draft ? null : now,
    );
    return this.sql
      .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
      .one().id;
  }

  update(id: number, p: ReleasePatch, now: number): void {
    const cur = this.get({ id }, true);
    if (cur === undefined) throw new Error(`release ${id} not found`);
    const draft = p.draft ?? cur.draft !== 0;
    this.sql.exec(
      "UPDATE releases SET tag = ?, target = ?, name = ?, body = ?, draft = ?, prerelease = ?, published_at = ? WHERE id = ?",
      p.tag ?? cur.tag,
      p.target ?? cur.target,
      p.name === undefined ? cur.name : p.name,
      p.body === undefined ? cur.body : p.body,
      draft ? 1 : 0,
      (p.prerelease ?? cur.prerelease !== 0) ? 1 : 0,
      draft ? null : (cur.publishedAt ?? now),
      id,
    );
  }

  /** Delete a release and its asset rows; returns the asset ids (their R2 keys go next). */
  delete(id: number): number[] | undefined {
    if (
      this.sql.exec("SELECT 1 FROM releases WHERE id = ?", id).toArray()
        .length === 0
    )
      return undefined;
    const ids = this.sql
      .exec<{ id: number }>(
        "SELECT id FROM release_assets WHERE release = ?",
        id,
      )
      .toArray()
      .map((a) => a.id);
    this.sql.exec("DELETE FROM release_assets WHERE release = ?", id);
    this.sql.exec("DELETE FROM releases WHERE id = ?", id);
    return ids;
  }

  asset(id: number): AssetRow | undefined {
    return this.sql
      .exec<AssetRow>(`SELECT ${ACOLS} FROM release_assets WHERE id = ?`, id)
      .toArray()[0];
  }

  assetByName(release: number, name: string): AssetRow | undefined {
    return this.sql
      .exec<AssetRow>(
        `SELECT ${ACOLS} FROM release_assets WHERE release = ? AND name = ?`,
        release,
        name,
      )
      .toArray()[0];
  }

  assetCount(release: number): number {
    return this.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM release_assets WHERE release = ?",
        release,
      )
      .one().n;
  }

  /**
   * Reserve an asset row in state "starter". A name already uploaded is refused; a "starter" of
   * the same name (an upload that never finished) is taken over.
   */
  reserveAsset(
    release: number,
    a: {
      name: string;
      label: string | null;
      contentType: string;
      size: number;
      uploadId: string | null;
    },
    by: string,
    kind: Kind,
    now: number,
  ): AssetRow | "exists" | "full" {
    const old = this.assetByName(release, a.name);
    if (old?.state === "uploaded") return "exists";
    if (old === undefined && this.assetCount(release) >= MAX_ASSETS)
      return "full";
    if (old !== undefined)
      this.sql.exec(
        "UPDATE release_assets SET label = ?, content_type = ?, size = ?, upload_id = ?, uploader = ?, uploader_kind = ?, updated_at = ? WHERE id = ?",
        a.label,
        a.contentType,
        a.size,
        a.uploadId,
        by,
        kind,
        now,
        old.id,
      );
    else
      this.sql.exec(
        "INSERT INTO release_assets (release, name, label, content_type, size, state, upload_id, uploader, uploader_kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'starter', ?, ?, ?, ?, ?)",
        release,
        a.name,
        a.label,
        a.contentType,
        a.size,
        a.uploadId,
        by,
        kind,
        now,
        now,
      );
    const row = this.assetByName(release, a.name);
    if (row === undefined)
      throw new Error(`asset ${a.name} not found after its write`);
    return row;
  }

  finishAsset(id: number, size: number, now: number): AssetRow | undefined {
    this.sql.exec(
      "UPDATE release_assets SET state = 'uploaded', size = ?, upload_id = NULL, updated_at = ? WHERE id = ?",
      size,
      now,
      id,
    );
    return this.asset(id);
  }

  patchAsset(
    id: number,
    name: string | undefined,
    label: string | undefined,
    now: number,
  ): AssetRow | "exists" | undefined {
    const a = this.asset(id);
    if (a === undefined) return undefined;
    if (
      name !== undefined &&
      name !== a.name &&
      this.assetByName(a.release, name) !== undefined
    )
      return "exists";
    this.sql.exec(
      "UPDATE release_assets SET name = ?, label = ?, updated_at = ? WHERE id = ?",
      name ?? a.name,
      label ?? a.label,
      now,
      id,
    );
    return this.asset(id);
  }

  deleteAsset(id: number): AssetRow | undefined {
    const a = this.asset(id);
    if (a !== undefined)
      this.sql.exec("DELETE FROM release_assets WHERE id = ?", id);
    return a;
  }

  /** An uploaded asset to download, by id or by (tag, name); counts the download. */
  download(
    w: { id: number } | { tag: string; name: string },
    drafts: boolean,
  ): AssetRow | undefined {
    const a =
      "id" in w
        ? this.sql
            .exec<AssetRow>(
              `SELECT ${ACOLS} FROM release_assets WHERE id = ? AND state = 'uploaded' AND release IN (SELECT id FROM releases WHERE ? OR draft = 0)`,
              w.id,
              drafts ? 1 : 0,
            )
            .toArray()[0]
        : this.sql
            .exec<AssetRow>(
              `SELECT ${ACOLS} FROM release_assets WHERE name = ? AND state = 'uploaded' AND release = (SELECT id FROM releases WHERE tag = ? AND (? OR draft = 0))`,
              w.name,
              w.tag,
              drafts ? 1 : 0,
            )
            .toArray()[0];
    if (a !== undefined)
      this.sql.exec(
        "UPDATE release_assets SET downloads = downloads + 1 WHERE id = ?",
        a.id,
      );
    return a;
  }
}
