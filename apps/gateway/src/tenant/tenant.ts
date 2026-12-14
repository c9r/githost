// The Tenant Domain's types (backend-types): its entity, Context and access shapes.
// program projects/platform/notebooks/tenant-domain.md.
import type { Env } from "../env";

/** The address of a Tenant: the account it's named for. */
interface TenantRef {
  readonly tenantId: number;
}

/** What defines a Tenant: its account's login and kind. */
interface TenantDef extends TenantRef {
  readonly login: string;
  readonly kind: TenantKind;
}

/** A Tenant as stored. */
interface TenantVal extends TenantDef {
  readonly createdAt: number;
}

/**
 * A Tenant row as DO SQL returns it: the same columns as Val. The index signature is what
 * `SqlStorage.exec`'s type asks for; no field differs, so no conversion.
 */
type TenantRow = TenantVal & Record<string, SqlStorageValue>;

/** The kind of account a Tenant is named for. */
type TenantKind = "User" | "Organization";

/**
 * A constructed Tenant's loaded state (backend-types): cached on the object after its first
 * load. `entity` is the only field that changes.
 */
interface TenantContext {
  readonly env: Env;
  readonly state: DurableObjectState<{}>;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  entity: TenantVal;
}

/** The name a Tenant's object is addressed by. */
function tenantObjectName(ref: TenantRef): string {
  return "t" + String(ref.tenantId);
}

export type {
  TenantRef as Ref,
  TenantDef as Def,
  TenantVal as Val,
  TenantRow as Row,
  TenantKind as Kind,
  TenantContext as Context,
};
export { tenantObjectName as objectName };
