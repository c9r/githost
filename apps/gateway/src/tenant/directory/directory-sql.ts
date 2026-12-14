// The directory aspect's tables (backend-sql). Writes come from replication (ingest); reads of
// other aspects go through the one rule's SQL (tenant/reach/reach-sql.ts), which joins `repos`
// and `accounts` by name.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/tenant-domain/directory/0001-initial.sql";
import type { Migration } from "../../migrate";
import type * as Directory from "./directory";

const directoryMigrations: readonly Migration[] = [
  { aspect: "directory", version: 1, name: "initial", sql: migration0001 },
];

/** A repository row as DO SQL returns it. */
type DirectoryRepoRow = Directory.RepoDef & Record<string, SqlStorageValue>;

/** An account row as DO SQL returns it. */
type DirectoryAccountRow = Directory.AccountDef &
  Record<string, SqlStorageValue>;

/** Insert or replace a repository. */
function putRepo(sql: SqlStorage, repo: Directory.RepoDef): Directory.RepoDef {
  return sql
    .exec<DirectoryRepoRow>(
      "INSERT INTO repos (tenantId, repoId, name, owner, visibility) " +
        "VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (tenantId, repoId) DO UPDATE SET " +
        "name = excluded.name, owner = excluded.owner, visibility = excluded.visibility " +
        "RETURNING tenantId, repoId, name, owner, visibility",
      repo.tenantId,
      repo.repoId,
      repo.name,
      repo.owner.toLowerCase(),
      repo.visibility,
    )
    .one();
}

/** Insert or replace an account. */
function putAccount(
  sql: SqlStorage,
  account: Directory.AccountDef,
): Directory.AccountDef {
  return sql
    .exec<DirectoryAccountRow>(
      "INSERT INTO accounts (tenantId, login, accountId, kind, botOwner) " +
        "VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (tenantId, login) DO UPDATE SET " +
        "accountId = excluded.accountId, kind = excluded.kind, botOwner = excluded.botOwner " +
        "RETURNING tenantId, login, accountId, kind, botOwner",
      account.tenantId,
      account.login.toLowerCase(),
      account.accountId,
      account.kind,
      account.botOwner === null ? null : account.botOwner.toLowerCase(),
    )
    .one();
}

export { directoryMigrations as migrations, putRepo, putAccount };
