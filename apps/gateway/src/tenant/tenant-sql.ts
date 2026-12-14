// The Tenant entity row (backend-sql): one per object, written once by construction.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/tenant-domain/tenant/0001-initial.sql";
import type { Migration } from "../migrate";
import type * as Tenant from "./tenant";

const tenantMigrations: readonly Migration[] = [
  { aspect: "tenant", version: 1, name: "initial", sql: migration0001 },
];

/**
 * The entity row, or undefined on an object never constructed. Whether the table exists is read
 * from sqlite_master, which writes nothing; any other failure (a broken migration, corrupt storage)
 * throws, rather than reading as "never constructed" and inviting a second construction.
 */
function selectTenant(sql: SqlStorage): Tenant.Val | undefined {
  const table = sql
    .exec<TableRow>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tenant'",
    )
    .toArray();
  if (table.length === 0) return undefined;
  return sql
    .exec<Tenant.Row>("SELECT tenantId, login, kind, createdAt FROM tenant")
    .toArray()[0];
}

/** A row of sqlite_master, as far as the existence check reads it. */
type TableRow = { readonly name: string } & Record<string, SqlStorageValue>;

/** The entity row, written by construction. */
function insertTenant(
  sql: SqlStorage,
  params: Tenant.Def & Partial<Tenant.Val>,
): Tenant.Val {
  const cursor = sql.exec<Tenant.Row>(
    "INSERT INTO tenant (tenantId, login, kind, createdAt) " +
      "VALUES (?, ?, ?, ?) " +
      "RETURNING tenantId, login, kind, createdAt",
    params.tenantId,
    // Lowercased as every login the Tenant keeps (departure 6); display forms are the
    // Account's.
    params.login.toLowerCase(),
    params.kind,
    params.createdAt ?? Date.now(),
  );
  return cursor.one();
}

export {
  tenantMigrations as migrations,
  selectTenant as select,
  insertTenant as insert,
};
