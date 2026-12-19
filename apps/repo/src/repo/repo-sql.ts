// The repo aspect's tables: the repository row and the job rows of the delete and transfer sagas.
// Only this module writes them. Every cursor is read (`.one()` / `.toArray()`), so no RETURNING is
// left unread to break the next transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/repo/0001-repo.sql";
import migration0002 from "../../migrations/repo/0002-audit.sql";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "./repo.ts";

const repoMigrations: readonly Migration[] = [
  { aspect: "repo", version: 1, name: "repo", sql: migration0001 },
  { aspect: "repo", version: 2, name: "audit", sql: migration0002 },
];

/** The row as SQL holds it: settings as JSON, the version as a counter. */
type RepoRow = {
  readonly repoId: number;
  readonly ownerId: number;
  readonly tenantId: number;
  readonly name: string;
  readonly description: string | null;
  readonly homepage: string | null;
  readonly visibility: Repo.Visibility;
  readonly defaultBranch: string;
  readonly state: Repo.State;
  readonly generation: number;
  readonly parentId: number | null;
  readonly settings: string;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly pushedAt: number | null;
  readonly wikiOf: number | null;
  readonly wikiId: number | null;
};

const COLUMNS =
  "repo_id AS repoId, owner_id AS ownerId, tenant_id AS tenantId, name, description, homepage, " +
  "visibility, default_branch AS defaultBranch, state, generation, parent_id AS parentId, settings, " +
  "version, created_at AS createdAt, updated_at AS updatedAt, pushed_at AS pushedAt, " +
  "wiki_of AS wikiOf, wiki_id AS wikiId";

const DEFAULT_SETTINGS: Repo.Settings = {
  hasIssues: true,
  hasProjects: true,
  hasWiki: true,
  archived: false,
  allowMergeCommit: true,
  allowSquashMerge: true,
  allowRebaseMerge: true,
  allowAutoMerge: false,
  deleteBranchOnMerge: false,
  publicStatuses: false,
  secretScanningPushProtection: true,
};

function fromRepoRow(row: RepoRow): Repo.Val {
  const parsed: unknown = JSON.parse(row.settings);
  const settings: Repo.Settings = {
    ...DEFAULT_SETTINGS,
    ...(typeof parsed === "object" && parsed !== null ? parsed : {}),
  };
  return {
    repoId: row.repoId,
    ownerId: row.ownerId,
    tenantId: row.tenantId,
    name: row.name,
    description: row.description,
    homepage: row.homepage,
    visibility: row.visibility,
    defaultBranch: row.defaultBranch,
    state: row.state,
    generation: row.generation,
    parentId: row.parentId,
    settings,
    version: String(row.version),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    pushedAt: row.pushedAt,
    wikiOf: row.wikiOf,
    wikiId: row.wikiId,
  };
}

/** The repository row, whatever its state; undefined before construction. */
function selectRepo(sql: SqlStorage): Repo.Val | undefined {
  const row = sql
    .exec<RepoRow>(`SELECT ${COLUMNS} FROM repo LIMIT 1`)
    .toArray()[0];
  return row === undefined ? undefined : fromRepoRow(row);
}

/** Whether the object still holds a repository: false after construction never ran, or after the wipe. */
function repoExists(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'repo'",
      )
      .one().n > 0 && selectRepo(sql) !== undefined
  );
}

/** What construction takes: the defining fields, and optionally the rest (a fork's parent). */
type RepoInsert = Repo.Def & {
  readonly defaultBranch?: string | undefined;
  readonly description?: string | null | undefined;
  readonly homepage?: string | null | undefined;
  readonly parentId?: number | null | undefined;
  readonly settings?: Partial<Repo.Settings> | undefined;
  /** A wiki's parent (wiki/wiki.ts): absent for any other repository. */
  readonly wikiOf?: number | null | undefined;
};

function insertRepo(sql: SqlStorage, r: RepoInsert, now: number): Repo.Val {
  sql.exec(
    "INSERT INTO repo (repo_id, owner_id, tenant_id, name, description, homepage, visibility, " +
      "default_branch, state, generation, parent_id, settings, version, created_at, updated_at, wiki_of) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'live', 0, ?, ?, 1, ?, ?, ?)",
    r.repoId,
    r.ownerId,
    r.tenantId,
    r.name,
    r.description ?? null,
    r.homepage ?? null,
    r.visibility,
    r.defaultBranch ?? "main",
    r.parentId ?? null,
    JSON.stringify({ ...DEFAULT_SETTINGS, ...r.settings }),
    now,
    now,
    r.wikiOf ?? null,
  );
  const made = selectRepo(sql);
  if (made === undefined) throw new Error("repo row missing after insert");
  return made;
}

/**
 * After a change to the row's name, owner, payer, visibility or state, in its transaction: its wiki,
 * if it has one, is told (wiki/wiki-actor.ts `wiki/sync`), so it reads and writes as this does. Here,
 * where the row is written, so no writer of it can leave its wiki behind.
 */
function tellWiki(sql: SqlStorage, row: Repo.Val, now: number): void {
  if (row.wikiId === null) return;
  // Coalesced: while one waits, another change writes nothing; it tells the row as it is when it runs.
  QueueSql.ensure(
    sql,
    { type: "wiki/sync" },
    { priority: Queue.PRIORITY_FOREGROUND, scheduled: now },
  );
}

/** Apply an edit to the row and bump its version. The caller has validated it. */
function updateRepo(
  sql: SqlStorage,
  current: Repo.Val,
  edit: Repo.Edit,
  now: number,
): Repo.Val {
  const moved =
    edit.visibility !== undefined && edit.visibility !== current.visibility;
  const settings: Repo.Settings = {
    ...current.settings,
    // Whoever may read it changed: its agents' statuses are theirs only if this edit says so.
    ...(moved ? { publicStatuses: false } : {}),
    ...edit.settings,
  };
  sql.exec(
    "UPDATE repo SET name = ?, description = ?, homepage = ?, visibility = ?, default_branch = ?, " +
      "settings = ?, version = version + 1, updated_at = ?",
    edit.name ?? current.name,
    edit.description !== undefined ? edit.description : current.description,
    edit.homepage !== undefined ? edit.homepage : current.homepage,
    edit.visibility ?? current.visibility,
    edit.defaultBranch ?? current.defaultBranch,
    JSON.stringify(settings),
    now,
  );
  const after = selectRepo(sql);
  if (after === undefined) throw new Error("repo row missing after update");
  tellWiki(sql, after, now);
  return after;
}

/**
 * A push moved a ref: pushed_at, which GitHub's `pushed` order reads. Not the version: a push isn't
 * an edit, and mustn't fail an edit's If-Match.
 */
function setPushedAt(sql: SqlStorage, now: number): void {
  sql.exec("UPDATE repo SET pushed_at = ? RETURNING pushed_at", now).toArray();
}

/** Change the owner and payer, bumping the generation to the transfer's. */
function updateRepoOwner(
  sql: SqlStorage,
  t: Repo.Transfer,
  now: number,
): Repo.Val {
  sql.exec(
    "UPDATE repo SET owner_id = ?, tenant_id = ?, generation = ?, version = version + 1, updated_at = ?",
    t.to,
    t.toTenant,
    t.generation,
    now,
  );
  const after = selectRepo(sql);
  if (after === undefined) throw new Error("repo row missing after transfer");
  tellWiki(sql, after, now);
  return after;
}

/** A parent's wiki is made (wiki/wiki-ops.ts): its id, which its changes are told to. */
function setRepoWikiId(sql: SqlStorage, wikiId: number): void {
  sql.exec("UPDATE repo SET wiki_id = ? RETURNING repo_id", wikiId).toArray();
}

/** In a wiki, the version of its parent's row it last applied; null before the first. */
function selectRepoWikiSynced(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ synced: number | null }>("SELECT wiki_synced AS synced FROM repo")
      .toArray()[0]?.synced ?? null
  );
}

/**
 * In a wiki, what it follows of its parent's row (wiki/wiki-ops.ts sync), when `sync.version` is
 * newer than the last it applied; or, when the wiki `asked`, when that's still the one it had applied
 * as it asked. Whether it changed.
 */
function syncRepoWiki(
  sql: SqlStorage,
  sync: {
    readonly version: number;
    readonly name: string;
    readonly ownerId: number;
    readonly tenantId: number;
    readonly visibility: Repo.Visibility;
    readonly state: Repo.State;
    readonly archived: boolean;
    readonly hasWiki: boolean;
  },
  now: number,
  asked?: { readonly since: number | null },
): boolean {
  return (
    sql
      .exec(
        "UPDATE repo SET name = ?, owner_id = ?, tenant_id = ?, visibility = ?, state = ?, " +
          "settings = json_set(settings, '$.archived', json(?), '$.hasWiki', json(?)), wiki_synced = ?, version = version + 1, updated_at = ? " +
          "WHERE wiki_of IS NOT NULL AND " +
          (asked === undefined
            ? "(wiki_synced IS NULL OR wiki_synced < ?)"
            : "wiki_synced IS ?") +
          " RETURNING repo_id",
        sync.name,
        sync.ownerId,
        sync.tenantId,
        sync.visibility,
        sync.state,
        sync.archived ? "true" : "false",
        sync.hasWiki ? "true" : "false",
        sync.version,
        now,
        asked === undefined ? sync.version : asked.since,
      )
      .toArray().length > 0
  );
}

/** The tombstone: every route's gate reads `state` and answers not-found from here on, but restore's and purge's. */
function setRepoState(sql: SqlStorage, state: Repo.State, now: number): void {
  sql.exec(
    "UPDATE repo SET state = ?, version = version + 1, updated_at = ?",
    state,
    now,
  );
  const after = selectRepo(sql);
  if (after !== undefined) tellWiki(sql, after, now);
}

/** The delete saga's job row (program notebooks/repo-domain-sagas.md). */
interface RepoDeletion {
  readonly repoId: number;
  readonly startedAt: number;
  /** The window's end: the purge runs then, unless an admin's runs first or a restore ends it. */
  readonly restorableUntil: number;
  readonly byId: number | null;
  readonly lastSeq: number;
  readonly marked: boolean;
  readonly drained: boolean;
  readonly uncounted: boolean;
  /** Set when the purge began: the parts after it run only then. */
  readonly purgedAt: number | null;
  readonly purgedBy: number | null;
  readonly purgeDrained: boolean;
  readonly unlisted: boolean;
  readonly released: boolean;
  readonly failures: number;
  readonly lastError: string | null;
  /** The act that deleted it, then the one that began its purge. */
  readonly cause: Audit.Cause | null;
}

/** The parts of the delete saga, in order: each a flag on the job row. The window's three, then the purge's. */
type RepoDeletionPart =
  | "marked"
  | "drained"
  | "uncounted"
  | "purge_drained"
  | "unlisted"
  | "released";

type RepoDeletionRow = {
  readonly repoId: number;
  readonly startedAt: number;
  readonly restorableUntil: number;
  readonly byId: number | null;
  readonly lastSeq: number;
  readonly marked: number;
  readonly drained: number;
  readonly uncounted: number;
  readonly purgedAt: number | null;
  readonly purgedBy: number | null;
  readonly purgeDrained: number;
  readonly unlisted: number;
  readonly released: number;
  readonly failures: number;
  readonly lastError: string | null;
  readonly cause: string | null;
};

/** The act in force as a saga's row keeps it, for what the saga does elsewhere. */
const causeNow = (sql: SqlStorage): string | null => {
  const cause = AuditSql.currentCause(sql);
  return cause === null ? null : JSON.stringify(cause);
};

const causeOf = (stored: string | null): Audit.Cause | null =>
  stored === null ? null : Audit.parseCause(JSON.parse(stored));

/** What starts a deletion: who asked, the seq of its `deleted` event, and when its window ends. */
interface RepoDeletionDef {
  readonly repoId: number;
  readonly byId: number | null;
  readonly lastSeq: number;
  readonly restorableUntil: number;
}

function insertRepoDeletion(
  sql: SqlStorage,
  d: RepoDeletionDef,
  now: number,
): void {
  sql.exec(
    "INSERT INTO repo_deletion (repo_id, started_at, restorable_until, by_id, last_seq, cause) VALUES (?, ?, ?, ?, ?, ?)",
    d.repoId,
    now,
    d.restorableUntil,
    d.byId,
    d.lastSeq,
    causeNow(sql),
  );
}

function selectRepoDeletion(sql: SqlStorage): RepoDeletion | undefined {
  const row = sql
    .exec<RepoDeletionRow>(
      "SELECT repo_id AS repoId, started_at AS startedAt, restorable_until AS restorableUntil, by_id AS byId, " +
        "last_seq AS lastSeq, marked, drained, uncounted, purged_at AS purgedAt, purged_by AS purgedBy, " +
        "purge_drained AS purgeDrained, unlisted, released, failures, last_error AS lastError, cause " +
        "FROM repo_deletion LIMIT 1",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        marked: row.marked !== 0,
        drained: row.drained !== 0,
        uncounted: row.uncounted !== 0,
        purgeDrained: row.purgeDrained !== 0,
        unlisted: row.unlisted !== 0,
        released: row.released !== 0,
        cause: causeOf(row.cause),
      };
}

/** A part done: its flag set, in the transaction after its call answered. */
function markRepoDeletionPart(sql: SqlStorage, part: RepoDeletionPart): void {
  // The column name comes from the closed union above, never from input.
  sql.exec("UPDATE repo_deletion SET " + part + " = 1, last_error = NULL");
}

/** The purge begins (an admin's, or the window's end): its parts may run from here. */
function startRepoPurge(
  sql: SqlStorage,
  byId: number | null,
  now: number,
): void {
  sql.exec(
    "UPDATE repo_deletion SET purged_at = ?, purged_by = ?, cause = ?, failures = 0, last_error = NULL WHERE purged_at IS NULL",
    now,
    byId,
    causeNow(sql),
  );
}

/** A restore ends the deletion: the job row goes, and the scheduled purge finds nothing. */
function deleteRepoDeletion(sql: SqlStorage): void {
  sql.exec("DELETE FROM repo_deletion");
}

function failRepoDeletion(sql: SqlStorage, error: string): number {
  return sql
    .exec<{ failures: number }>(
      "UPDATE repo_deletion SET failures = failures + 1, last_error = ? RETURNING failures",
      error,
    )
    .one().failures;
}

/** The restore saga's job row. */
interface RepoRestore {
  readonly reservationId: string;
  readonly relisted: boolean;
  readonly settled: boolean;
  readonly failures: number;
}

type RepoRestoreRow = {
  readonly reservationId: string;
  readonly relisted: number;
  readonly settled: number;
  readonly failures: number;
};

function insertRepoRestore(
  sql: SqlStorage,
  reservationId: string,
  now: number,
): void {
  sql.exec(
    "INSERT INTO repo_restore (id, reservation_id, started_at) VALUES (1, ?, ?)",
    reservationId,
    now,
  );
}

function selectRepoRestore(sql: SqlStorage): RepoRestore | undefined {
  const row = sql
    .exec<RepoRestoreRow>(
      "SELECT reservation_id AS reservationId, relisted, settled, failures FROM repo_restore WHERE id = 1",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { ...row, relisted: row.relisted !== 0, settled: row.settled !== 0 };
}

/** The restore saga's parts, in order. */
type RepoRestorePart = "relisted" | "settled";

function markRepoRestorePart(sql: SqlStorage, part: RepoRestorePart): void {
  // The column name comes from the closed union above, never from input.
  sql.exec(
    "UPDATE repo_restore SET " + part + " = 1, last_error = NULL WHERE id = 1",
  );
}

function failRepoRestore(sql: SqlStorage, error: string): number {
  return sql
    .exec<{ failures: number }>(
      "UPDATE repo_restore SET failures = failures + 1, last_error = ? WHERE id = 1 RETURNING failures",
      error,
    )
    .one().failures;
}

function deleteRepoRestore(sql: SqlStorage): void {
  sql.exec("DELETE FROM repo_restore WHERE id = 1");
}

export type {
  RepoRow as Row,
  RepoInsert as Insert,
  RepoDeletion as Deletion,
  RepoDeletionDef as DeletionDef,
  RepoDeletionPart as DeletionPart,
  RepoRestore as Restore,
  RepoRestorePart as RestorePart,
};
export {
  repoMigrations as migrations,
  causeNow,
  causeOf,
  DEFAULT_SETTINGS,
  fromRepoRow as fromRow,
  selectRepo as select,
  repoExists as exists,
  insertRepo as insert,
  updateRepo as update,
  setPushedAt,
  updateRepoOwner as updateOwner,
  setRepoState as setState,
  setRepoWikiId as setWikiId,
  selectRepoWikiSynced as selectWikiSynced,
  syncRepoWiki as syncWiki,
  insertRepoDeletion as insertDeletion,
  selectRepoDeletion as selectDeletion,
  markRepoDeletionPart as markDeletionPart,
  startRepoPurge as startPurge,
  deleteRepoDeletion as deleteDeletion,
  failRepoDeletion as failDeletion,
  insertRepoRestore as insertRestore,
  selectRepoRestore as selectRestore,
  markRepoRestorePart as markRestorePart,
  failRepoRestore as failRestore,
  deleteRepoRestore as deleteRestore,
};
