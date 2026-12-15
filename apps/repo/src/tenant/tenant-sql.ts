// The tenant aspect's table: the entity row and its epoch. Only this module writes it. Every
// cursor is read, so no RETURNING is left open across a transaction.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/tenant/0001-tenant.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Tenant from "./tenant.ts";

const tenantMigrations: readonly Migration[] = [
  { aspect: "tenant", version: 1, name: "tenant", sql: migration0001 },
];

type TenantRow = {
  readonly tenantId: number;
  readonly kind: Tenant.Kind;
  readonly epoch: number;
  readonly createdAt: number;
};

const COLUMNS = "tenant_id AS tenantId, kind, epoch, created_at AS createdAt";

/** The Tenant's row as stored, with its epoch; undefined before construction. */
interface TenantEntity extends Tenant.Val {
  readonly epoch: number;
}

function selectTenant(sql: SqlStorage): TenantEntity | undefined {
  return sql
    .exec<TenantRow>("SELECT " + COLUMNS + " FROM tenant LIMIT 1")
    .toArray()[0];
}

function insertTenant(
  sql: SqlStorage,
  def: Tenant.Def,
  now: number,
): TenantEntity {
  return sql
    .exec<TenantRow>(
      "INSERT INTO tenant (tenant_id, kind, epoch, created_at) VALUES (?, ?, 0, ?) " +
        "RETURNING " +
        COLUMNS,
      def.tenantId,
      def.kind,
      now,
    )
    .one();
}

/** Bump the epoch: a rule input changed, so every older signature misses. */
function bumpEpoch(sql: SqlStorage): number {
  return sql
    .exec<{ readonly epoch: number }>(
      "UPDATE tenant SET epoch = epoch + 1 RETURNING epoch",
    )
    .one().epoch;
}

/** The entity as the contract answers it (the epoch is the rule's, not the entity's). */
function tenantVal(e: TenantEntity): Tenant.Val {
  return { tenantId: e.tenantId, kind: e.kind, createdAt: e.createdAt };
}

export type { TenantEntity as Entity };
export {
  tenantMigrations as migrations,
  selectTenant as select,
  insertTenant as insert,
  bumpEpoch,
  tenantVal as val,
};
