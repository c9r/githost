// The repo aspect's tables: the repository row and the job rows of the delete and transfer sagas.
// Only this module writes them. Every cursor is read (`.one()` / `.toArray()`), so no RETURNING is
// left unread to break the next transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/repo/0001-repo.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Repo from "./repo.ts";

const repoMigrations: readonly Migration[] = [
  { aspect: "repo", version: 1, name: "repo", sql: migration0001 },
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
};

const COLUMNS =
  "repo_id AS repoId, owner_id AS ownerId, tenant_id AS tenantId, name, description, homepage, " +
  "visibility, default_branch AS defaultBranch, state, generation, parent_id AS parentId, settings, " +
  "version, created_at AS createdAt, updated_at AS updatedAt, pushed_at AS pushedAt";

const DEFAULT_SETTINGS: Repo.Settings = {
  hasIssues: true,
  hasProjects: true,
  hasWiki: false,
  archived: false,
  allowMergeCommit: true,
  allowSquashMerge: true,
  allowRebaseMerge: true,
  allowAutoMerge: false,
  deleteBranchOnMerge: false,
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
  readonly parentId?: number | null | undefined;
  readonly settings?: Partial<Repo.Settings> | undefined;
};

function insertRepo(sql: SqlStorage, r: RepoInsert, now: number): Repo.Val {
  sql.exec(
    "INSERT INTO repo (repo_id, owner_id, tenant_id, name, description, homepage, visibility, " +
      "default_branch, state, generation, parent_id, settings, version, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'live', 0, ?, ?, 1, ?, ?)",
    r.repoId,
    r.ownerId,
    r.tenantId,
    r.name,
    r.description ?? null,
    r.visibility,
    r.defaultBranch ?? "main",
    r.parentId ?? null,
    JSON.stringify({ ...DEFAULT_SETTINGS, ...r.settings }),
    now,
    now,
  );
  const made = selectRepo(sql);
  if (made === undefined) throw new Error("repo row missing after insert");
  return made;
}

/** Apply an edit to the row and bump its version. The caller has validated it. */
function updateRepo(
  sql: SqlStorage,
  current: Repo.Val,
  edit: Repo.Edit,
  now: number,
): Repo.Val {
  const settings: Repo.Settings = { ...current.settings, ...edit.settings };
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
  return after;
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
  return after;
}

/** The tombstone: every route's gate reads `state` and answers not-found from here on. */
function markRepoDeleting(sql: SqlStorage, now: number): void {
  sql.exec(
    "UPDATE repo SET state = 'deleting', version = version + 1, updated_at = ?",
    now,
  );
}

/** The delete saga's job row (program notebooks/repo-domain-sagas.md). */
interface RepoDeletion {
  readonly repoId: number;
  readonly startedAt: number;
  readonly byId: number | null;
  readonly lastSeq: number;
  readonly marked: boolean;
  readonly drained: boolean;
  readonly uncounted: boolean;
  readonly unlisted: boolean;
  readonly released: boolean;
  readonly failures: number;
  readonly lastError: string | null;
}

/** The parts of the delete saga, in order: each a flag on the job row. */
type RepoDeletionPart =
  | "marked"
  | "drained"
  | "uncounted"
  | "unlisted"
  | "released";

type RepoDeletionRow = {
  readonly repoId: number;
  readonly startedAt: number;
  readonly byId: number | null;
  readonly lastSeq: number;
  readonly marked: number;
  readonly drained: number;
  readonly uncounted: number;
  readonly unlisted: number;
  readonly released: number;
  readonly failures: number;
  readonly lastError: string | null;
};

/** What starts a deletion: who asked, and the seq of its `deleted` event, the last the stream sends. */
interface RepoDeletionDef {
  readonly repoId: number;
  readonly byId: number | null;
  readonly lastSeq: number;
}

function insertRepoDeletion(
  sql: SqlStorage,
  d: RepoDeletionDef,
  now: number,
): void {
  sql.exec(
    "INSERT INTO repo_deletion (repo_id, started_at, by_id, last_seq) VALUES (?, ?, ?, ?)",
    d.repoId,
    now,
    d.byId,
    d.lastSeq,
  );
}

function selectRepoDeletion(sql: SqlStorage): RepoDeletion | undefined {
  const row = sql
    .exec<RepoDeletionRow>(
      "SELECT repo_id AS repoId, started_at AS startedAt, by_id AS byId, last_seq AS lastSeq, marked, " +
        "drained, uncounted, unlisted, released, failures, last_error AS lastError FROM repo_deletion LIMIT 1",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        marked: row.marked !== 0,
        drained: row.drained !== 0,
        uncounted: row.uncounted !== 0,
        unlisted: row.unlisted !== 0,
        released: row.released !== 0,
      };
}

/** A part done: its flag set, in the transaction after its call answered. */
function markRepoDeletionPart(sql: SqlStorage, part: RepoDeletionPart): void {
  // The column name comes from the closed union above, never from input.
  sql.exec(`UPDATE repo_deletion SET ${part} = 1, last_error = NULL`);
}

function failRepoDeletion(sql: SqlStorage, error: string): number {
  return sql
    .exec<{ failures: number }>(
      "UPDATE repo_deletion SET failures = failures + 1, last_error = ? RETURNING failures",
      error,
    )
    .one().failures;
}

export type {
  RepoRow as Row,
  RepoInsert as Insert,
  RepoDeletion as Deletion,
  RepoDeletionDef as DeletionDef,
  RepoDeletionPart as DeletionPart,
};
export {
  repoMigrations as migrations,
  DEFAULT_SETTINGS,
  fromRepoRow as fromRow,
  selectRepo as select,
  repoExists as exists,
  insertRepo as insert,
  updateRepo as update,
  updateRepoOwner as updateOwner,
  markRepoDeleting as markDeleting,
  insertRepoDeletion as insertDeletion,
  selectRepoDeletion as selectDeletion,
  markRepoDeletionPart as markDeletionPart,
  failRepoDeletion as failDeletion,
};
