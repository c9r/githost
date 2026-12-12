import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

/**
 * A tenant's own store (program reads.md, "Tenants: complete isolation"): one Durable Object per
 * root project, an organization or a person's own account, `TENANT.idFromName("t<accountId>")`.
 * It holds the tenant's index (feed, repository list, review index, members, teams, team grants)
 * and the person's view across tenants, fed by the event consumers; every read of those is one
 * call here. Nothing global lives in it, and no request for one tenant can reach another's: a
 * request names the object by the tenant's id, which the directory (Registry, DB_ACCOUNTS) gives.
 *
 * Step 1 of the build: the class and its binding. Its tables and writers come next.
 */
export class Tenant extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }
}
