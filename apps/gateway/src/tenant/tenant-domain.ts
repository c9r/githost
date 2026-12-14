// The Tenant Domain (backend-domain): a tenant's index, rebuilt beside `Tenant` (src/tenant.ts)
// until its cutover (program projects/platform/notebooks/tenant-domain.md).
//
// So far: the class and its context, gated on the entity row. Its edge (fetch, the claims
// check, routes) and its queue come on the shared Domain module (src/domain/), which is under
// review; nothing calls this class yet.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { applyAspectMigrations } from "../migrate";
import * as DirectorySql from "./directory/directory-sql";
import * as ReachSql from "./reach/reach-sql";
import type * as Tenant from "./tenant";
import * as TenantSql from "./tenant-sql";

export class TenantDomain extends DurableObject<Env> {
  // Public, so the Domain's functions outside the class can reach them (backend-domain).
  declare ctx: DurableObjectState<{}>;
  declare env: Env;
  /** The loaded context, once the entity row exists. */
  context: Tenant.Context | undefined = undefined;
}

/** Every aspect's migrations, in order: the composing aspect's first. */
const MIGRATIONS = [
  ...TenantSql.migrations,
  ...DirectorySql.migrations,
  ...ReachSql.migrations,
];

/**
 * The context, if this Tenant was constructed (its entity row exists); undefined otherwise, and
 * then nothing is written: an object never constructed has no tables, so the entity read finds
 * nothing and the migrations don't run.
 */
function initTenantDomain(domain: TenantDomain): Tenant.Context | undefined {
  if (domain.context !== undefined) return domain.context;
  const entity = TenantSql.select(domain.ctx.storage.sql);
  if (entity === undefined) return undefined;
  return initTenantContext(domain, entity);
}

/** Apply the migrations and cache the context: on wake, and in construction before the insert. */
function initTenantContext(
  domain: TenantDomain,
  entity: Tenant.Val,
): Tenant.Context {
  applyAspectMigrations(domain.ctx.storage, MIGRATIONS);
  domain.context = {
    env: domain.env,
    state: domain.ctx,
    storage: domain.ctx.storage,
    sql: domain.ctx.storage.sql,
    entity,
  };
  return domain.context;
}

export { initTenantDomain, initTenantContext };
