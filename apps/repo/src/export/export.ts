// The export aspect's types (design/export-restore.md, docs/selfhost/backup.md): one repository's
// tables and objects, copied off this instance a page at a time. api's routes
// (/api/repos/:r/export/…) call RepoService's /export with S(api, export) on the caller's seal;
// RepoService asks this Domain for the manifest and the rows, and streams R2's objects itself.
//
// The snapshot is main's (apps/gateway/src/repo/export.ts): at the start, each exported table's
// highest rowid is its moment, and triggers save a row's first change since into `_x_o_<table>`, so
// a page is the live rows up to the moment with each changed one's saved copy in its place. Writes
// never wait for an export. A table without rowids is copied whole at the start instead.
import {
  requireService,
  type Accept,
  type OpenedClaims,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";

/** api's claim for an export, on the caller's seal. */
const API_EXPORT: Accept = { iss: ["api"], purpose: "export" };

/**
 * api's claim acting for a site administrator it has asked auth about (the operator's whole-instance
 * backup). A site administrator holds no role on a repository they aren't in; this claim lets them
 * export and restore one, and nothing else.
 */
const API_ADMIN: Accept = { iss: ["api"], purpose: "admin" };

/**
 * api's claim for the instance's own restore (api's admin/instance-restore.ts), acting for the site
 * administrator who started it. The only claim a restore's writes take: a person's own token, an
 * administrator's included, never restores into a repository or a Project.
 */
const API_RESTORE: Accept = { iss: ["api"], purpose: "instance-restore" };

/** What RepoService's restore routes take before the Domain decides: API_RESTORE, acting for someone. */
function requireRestoreClaims(opened: OpenedClaims | undefined): void {
  const c = requireService(opened, API_RESTORE);
  if (c.acting.kind !== "for")
    throw new HttpError({
      status: 403,
      type: "service-refused",
      message: "A restore acts for the administrator who started it",
    });
}

/** Either claim: what RepoService's export and restore routes take before the Domain decides. */
function requireExportClaims(opened: OpenedClaims | undefined): void {
  requireService(
    opened,
    opened?.claims.kind === "service" &&
      opened.claims.purpose === API_ADMIN.purpose
      ? API_ADMIN
      : API_EXPORT,
  );
}

/** The export format. Main's was 1; this instance reads and writes only 2 (export-restore.md). */
const EXPORT_FORMAT = 2;
/** Most bytes of rows one page carries. */
const PAGE_BYTES = 4 << 20;
/** Most rows one page reads, whatever their size. */
const PAGE_ROWS = 5000;
/** Most people one page of `people` names: their logins are one directory query. */
const PEOPLE_PAGE = 500;
/** Most objects one listing names (R2's list limit). */
const OBJECTS_PAGE = 1000;
/** A restore's staging not committed by then is dropped (export/restore-expire). */
const KEEP_MS = 86_400_000;
/**
 * An export's hold: one its client hasn't read for this long is dropped (export/expire), with its
 * triggers, copies and pins. Each read of its manifest, a page or its keys holds it this long again,
 * and every object read starts with its manifest. A client that dies mid-export (a closed laptop,
 * an OOM, a stopped container) frees the repository within it, where a day's hold locked its
 * collection, and under a column-adding deploy its writes (githost.ai, 2026-12-16, githost/program).
 * Long enough for one object's download between reads: a 1.3 GB pack at 1 MB/s is 22 minutes.
 */
const HOLD_MS = 30 * 60_000;

/** The export's own table of who its rows name: each account id, with its login. */
const PEOPLE = "people";
/** SQLite's AUTOINCREMENT counters: a restore mustn't reuse an id the export used. */
const SEQUENCES = "sqlite_sequence";

/** What kind of id a column holds, for a restore's remap: another instance has its own. */
type IdKind = "account" | "repo" | "network";

/** An exported table: its columns, its rows at the moment, and which columns hold ids. */
interface ExportTable {
  readonly name: string;
  readonly columns: readonly string[];
  readonly rows: number;
  readonly ids: Readonly<Record<string, IdKind>>;
  /**
   * export-tables.ts names it neither way: its rows as they are, with no word on which hold ids. A
   * restore has no table to put them in, so it leaves them in the copy.
   */
  readonly unknown?: true;
  /** Id columns export-tables.ts names that the table lacks: if it holds those ids under another name, a restore won't map them. */
  readonly missing_ids?: readonly string[];
}

/**
 * A git pack: `key` is its R2 key under `packs/` with the repository's storage key as `{key}`, and
 * `r2` is where it lies now (a fork's borrowed packs lie under its network's key).
 */
interface ExportPack {
  readonly key: string;
  readonly r2: string;
  readonly bytes: number;
  readonly objects: number;
}

/** An open snapshot's manifest, whichever kind of object it's of: everything a restore checks before it stages a row. */
interface ExportSnapshot {
  readonly format: number;
  readonly id: string;
  readonly exported_at: string;
  /** Every migration the exported state had applied, "aspect/version", sorted. */
  readonly migrations: readonly string[];
  readonly tables: readonly ExportTable[];
  readonly packs: readonly ExportPack[];
  /**
   * The R2 prefixes the client lists for the other objects (CI logs, release assets), with
   * `{key}` for the storage key and `{id}` for the repository's id.
   */
  readonly prefixes: readonly string[];
  readonly not_exported: Readonly<Record<string, string>>;
  /** The tables export-tables.ts names neither way that this export left out, each with its rows. */
  readonly unlisted: Readonly<Record<string, number>>;
}

/** A repository's export. */
interface ExportManifest extends ExportSnapshot {
  /** The repository as exported: its id tells its own references from another repository's. */
  readonly repo: {
    readonly id: number;
    readonly full_name: string;
    readonly visibility: string;
    readonly default_branch: string;
  };
}

/** Whether a snapshot's manifest is a repository's. */
function isRepositoryManifest(m: ExportSnapshot): m is ExportManifest {
  return "repo" in m;
}

/** A page of a table: `next` is the `after` of the next page, or null at the end. */
interface ExportPage {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly next: number | null;
}

/** A page of objects under a prefix, in the manifest's placeholder form. */
interface ObjectsPage {
  readonly objects: readonly { readonly path: string; readonly size: number }[];
  readonly cursor: string | null;
}

/** A path's placeholders filled in for repository `repoId`. */
function fillPath(path: string, repoId: number): string {
  return path
    .replaceAll("{key}", "r" + String(repoId))
    .replaceAll("{id}", String(repoId));
}

/**
 * The R2 key a manifest path names for repository `repoId`, or undefined when the path isn't one
 * the export holds: a listed pack, or under one of its prefixes, with no `..` or `//` (B-5). A pack
 * resolves to where it lies now (`r2`) when `packs` are an export's, or to `repoId`'s own key.
 */
function objectKey(
  m: {
    readonly packs: readonly { readonly key: string; readonly r2?: string }[];
    readonly prefixes: readonly string[];
  },
  path: string,
  repoId: number,
  where: "export" | "restore",
): string | undefined {
  if (path.includes("..") || path.includes("//")) return undefined;
  const pack = m.packs.find((p) => "packs/" + p.key === path);
  if (pack !== undefined)
    return where === "export" && pack.r2 !== undefined
      ? "packs/" + pack.r2
      : fillPath(path, repoId);
  if (path.startsWith("packs/")) return undefined;
  if (!m.prefixes.some((p) => path.startsWith(p) && path.length > p.length))
    return undefined;
  return fillPath(path, repoId);
}

export type {
  ExportManifest as Manifest,
  ExportPack as Pack,
  ExportPage as Page,
  ExportSnapshot as Snapshot,
  ExportTable as Table,
  IdKind,
  ObjectsPage,
};
export {
  API_ADMIN,
  API_EXPORT,
  API_RESTORE,
  requireExportClaims,
  requireRestoreClaims,
  EXPORT_FORMAT,
  HOLD_MS,
  KEEP_MS,
  OBJECTS_PAGE,
  PAGE_BYTES,
  PAGE_ROWS,
  PEOPLE,
  PEOPLE_PAGE,
  SEQUENCES,
  fillPath,
  isRepositoryManifest,
  objectKey,
};
