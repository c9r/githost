// The Tenant Domain's entity (backend-types): an owner's hub, one per User or Organization, named
// `t<accountId>`. Agents have no Tenant: an agent's home, and the Tenant of the repositories it
// owns, is its owner's (program projects/platform/notebooks/design/tenant.md).

import type { DomainStub } from "../lib/domain-fetch.ts";

/** The address of a Tenant: the User's or Organization's account id. */
interface TenantRef {
  readonly tenantId: number;
}

/** Only people and organizations own a Tenant. */
type TenantKind = "User" | "Organization";

/** What defines a Tenant. It's constructed from Account's `account/created` fact, or by Account's create. */
interface TenantDef extends TenantRef {
  readonly kind: TenantKind;
}

/** A Tenant as stored. */
interface TenantVal extends TenantDef {
  readonly createdAt: number;
}

/**
 * What a client needs to call a Tenant (backend-client): the namespace, and the seal the caller
 * minted for this one call (its purpose and `aud: ["t<id>"]`), or a principal's seal.
 */
interface TenantDomainAccess {
  /** The namespace binding, as far as the client uses it (env.TenantDomain satisfies it). */
  readonly TenantDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
}

/** The name a Tenant's object is addressed by. */
function tenantObjectName(ref: TenantRef): string {
  return "t" + String(ref.tenantId);
}

const TENANT_KINDS: readonly TenantKind[] = ["User", "Organization"];

function isTenantKind(v: unknown): v is TenantKind {
  return (
    typeof v === "string" && (TENANT_KINDS as readonly string[]).includes(v)
  );
}

export type {
  TenantRef as Ref,
  TenantKind as Kind,
  TenantDef as Def,
  TenantVal as Val,
  TenantDomainAccess as DomainAccess,
};
export {
  TENANT_KINDS as KINDS,
  isTenantKind as isKind,
  tenantObjectName as objectName,
};
