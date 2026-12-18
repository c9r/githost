// The Tenant Domain's entity (backend-types): an owner's hub, one per User or Organization, named
// `t<accountId>`. Agents have no Tenant: an agent's home, and the Tenant of the repositories it
// owns, is its owner's (program projects/platform/notebooks/design/tenant.md).

import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type { OpenedClaims } from "@githost/lib/claims";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type * as Reach from "./reach/reach.ts";
import type { RoleAskers } from "./reach/reach-askers.ts";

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

/**
 * What Account's create sends: the Def, and an organization's first owner (the person creating it),
 * written in the same transaction, so an org never exists without an owner. Null for a person.
 */
interface TenantConstruct extends TenantDef {
  readonly firstOwner: number | null;
  /**
   * An organization created with no owner, said so explicitly: the instance's own org (account 1),
   * which no person founded. Its owner routes answer 403 until an owner is added by an admin path.
   * Only with `firstOwner: null` and kind Organization.
   */
  readonly ownerless?: boolean | undefined;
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

/** The Domain's state for one invocation (backend-types): what every aspect's ops read and write. */
interface TenantContext {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** The entity row and its epoch; aspects reassign it after a write that changes it. */
  entity: TenantVal & { readonly epoch: number };
  /** Set while a queue message runs (lib/queue.ts). */
  activeStream: AbortController | undefined;
  /** The repositories that may hold a role this Tenant answered (reach-askers-ops.ts). */
  readonly askers: RoleAskers;
}

/** A Context and the claims the request carried (undefined: anonymous). */
interface TenantContextAccess {
  readonly context: TenantContext;
  readonly opened: OpenedClaims | undefined;
  /** The acting agent's grant, read at its home on this call; null: no agent acts, or it's unrestricted. */
  readonly grant: Reach.AgentGrant | null;
}

/** `GET /`: the entity, and an org's base role (null: none, and always for a person). */
interface TenantAnswer extends TenantVal {
  readonly base: Reach.Role | null;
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
  TenantConstruct as Construct,
  TenantVal as Val,
  TenantAnswer as Answer,
  TenantDomainAccess as DomainAccess,
  TenantContext as Context,
  TenantContextAccess as ContextAccess,
};
export {
  TENANT_KINDS as KINDS,
  isTenantKind as isKind,
  tenantObjectName as objectName,
};
