// The Tenant entity row (backend-sql): one per object, written once by construction.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/tenant-domain/tenant/0001-initial.sql";
import type { Migration } from "../migrate";
import type * as Tenant from "./tenant";

const tenantMigrations: readonly Migration[] = [
  { aspect: "tenant", version: 1, name: "initial", sql: migration0001 },
];

/** The entity row, or undefined on an object never constructed (no table yet: nothing is written). */
function selectTenant(sql: SqlStorage): Tenant.Val | undefined {
  try {
    const cursor = sql.exec<Tenant.Row>(
      "SELECT tenantId, login, kind, createdAt FROM tenant",
    );
    return cursor.toArray()[0];
  } catch {
    return undefined;
  }
}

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
    params.login,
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
