// The Tenant Domain's types (backend-types): its entity, Context and access shapes.
// program projects/platform/notebooks/tenant-domain.md.
import type {
  DurableObjectNamespace,
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import type { Env } from "../env";
import type { Claims } from "./tenant-auth";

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
  /** The running queue message's abort, while one runs (backend-actor preemption). */
  activeStream: AbortController | undefined;
}

/** For operations inside the Domain: its context, and who asked (undefined: anonymous). */
interface TenantContextAccess {
  readonly context: TenantContext;
  readonly claims: Claims | undefined;
}

/** For callers outside the Domain: the namespace, and the seal to send (backend-client). */
interface TenantDomainAccess {
  readonly TenantDomain: DurableObjectNamespace;
  readonly token: string | undefined;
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
  TenantContextAccess as ContextAccess,
  TenantDomainAccess as DomainAccess,
};
export { tenantObjectName as objectName };
