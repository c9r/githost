// The directory aspect's tables: the Tenant's repositories and the accounts it holds. Ingest writes
// them from the Repo and Account streams; nothing else does.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/directory/0001-directory.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Directory from "./directory.ts";

const directoryMigrations: readonly Migration[] = [
  { aspect: "directory", version: 1, name: "directory", sql: migration0001 },
];

/** A repository as stored: the entry without its owner's login, which accounts or the reader resolves. */
type RepoRow = {
  readonly repoId: number;
  readonly name: string;
  readonly ownerId: number;
  readonly visibility: Directory.Visibility;
};

type AccountRow = {
  readonly accountId: number;
  readonly login: string;
  readonly kind: Directory.AccountKind;
  readonly name: string;
  readonly ownerId: number | null;
};

const REPO_COLUMNS =
  "r.repo_id AS repoId, r.name AS name, r.owner_id AS ownerId, r.visibility AS visibility";
/** The same columns, unqualified, for RETURNING. */
const REPO_RETURNING =
  "repo_id AS repoId, name, owner_id AS ownerId, visibility";
const ACCOUNT_COLUMNS =
  "account_id AS accountId, login, kind, name, owner_id AS ownerId";

function putRepo(sql: SqlStorage, r: RepoRow): RepoRow {
  return sql
    .exec<RepoRow>(
      "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (repo_id) DO UPDATE SET name = excluded.name, owner_id = excluded.owner_id, " +
        "visibility = excluded.visibility RETURNING " +
        REPO_RETURNING,
      r.repoId,
      r.name,
      r.ownerId,
      r.visibility,
    )
    .one();
}

function renameRepo(
  sql: SqlStorage,
  repoId: number,
  name: string,
): RepoRow | undefined {
  return sql
    .exec<RepoRow>(
      "UPDATE repos SET name = ? WHERE repo_id = ? RETURNING " + REPO_RETURNING,
      name,
      repoId,
    )
    .toArray()[0];
}

function setVisibility(
  sql: SqlStorage,
  repoId: number,
  visibility: Directory.Visibility,
): RepoRow | undefined {
  return sql
    .exec<RepoRow>(
      "UPDATE repos SET visibility = ? WHERE repo_id = ? RETURNING " +
        REPO_RETURNING,
      visibility,
      repoId,
    )
    .toArray()[0];
}

/** Remove a repository and every fact about it the rule reads, in the caller's transaction. */
function removeRepo(sql: SqlStorage, repoId: number): RepoRow | undefined {
  sql
    .exec("DELETE FROM team_grants WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
  sql
    .exec("DELETE FROM access WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
  sql
    .exec(
      "DELETE FROM invitations WHERE repo_id = ? RETURNING invite_id",
      repoId,
    )
    .toArray();
  return sql
    .exec<RepoRow>(
      "DELETE FROM repos WHERE repo_id = ? RETURNING " + REPO_RETURNING,
      repoId,
    )
    .toArray()[0];
}

function selectRepo(sql: SqlStorage, repoId: number): RepoRow | undefined {
  return sql
    .exec<RepoRow>(
      "SELECT " + REPO_COLUMNS + " FROM repos AS r WHERE r.repo_id = ?",
      repoId,
    )
    .toArray()[0];
}

/** Every repository after `after`, by id: Account's listing (deletion, billing). */
function listRepos(sql: SqlStorage, after: number, limit: number): RepoRow[] {
  return sql
    .exec<RepoRow>(
      "SELECT " +
        REPO_COLUMNS +
        " FROM repos AS r WHERE r.repo_id > ? ORDER BY r.repo_id LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

function putAccount(sql: SqlStorage, a: AccountRow): AccountRow {
  return sql
    .exec<AccountRow>(
      "INSERT INTO accounts (account_id, login, kind, name, owner_id) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET login = excluded.login, kind = excluded.kind, " +
        "name = excluded.name, owner_id = excluded.owner_id RETURNING " +
        ACCOUNT_COLUMNS,
      a.accountId,
      a.login,
      a.kind,
      a.name,
      a.ownerId,
    )
    .one();
}

function renameAccount(
  sql: SqlStorage,
  accountId: number,
  login: string,
): AccountRow | undefined {
  return sql
    .exec<AccountRow>(
      "UPDATE accounts SET login = ? WHERE account_id = ? RETURNING " +
        ACCOUNT_COLUMNS,
      login,
      accountId,
    )
    .toArray()[0];
}

function setAccountName(
  sql: SqlStorage,
  accountId: number,
  name: string,
): AccountRow | undefined {
  return sql
    .exec<AccountRow>(
      "UPDATE accounts SET name = ? WHERE account_id = ? RETURNING " +
        ACCOUNT_COLUMNS,
      name,
      accountId,
    )
    .toArray()[0];
}

function removeAccount(
  sql: SqlStorage,
  accountId: number,
): AccountRow | undefined {
  return sql
    .exec<AccountRow>(
      "DELETE FROM accounts WHERE account_id = ? RETURNING " + ACCOUNT_COLUMNS,
      accountId,
    )
    .toArray()[0];
}

function selectAccount(
  sql: SqlStorage,
  accountId: number,
): AccountRow | undefined {
  return sql
    .exec<AccountRow>(
      "SELECT " + ACCOUNT_COLUMNS + " FROM accounts WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

/** The accounts among `ids` this Tenant holds (≤ 100 ids; the caller bounds them). */
function selectAccounts(sql: SqlStorage, ids: readonly number[]): AccountRow[] {
  if (ids.length === 0) return [];
  return sql
    .exec<AccountRow>(
      "SELECT " +
        ACCOUNT_COLUMNS +
        " FROM accounts WHERE account_id IN (" +
        ids.map(() => "?").join(", ") +
        ") ORDER BY account_id",
      ...ids,
    )
    .toArray();
}

export type { RepoRow, AccountRow };
export {
  directoryMigrations as migrations,
  REPO_COLUMNS,
  putRepo,
  renameRepo,
  setVisibility,
  removeRepo,
  selectRepo,
  listRepos,
  putAccount,
  renameAccount,
  setAccountName,
  removeAccount,
  selectAccount,
  selectAccounts,
};
