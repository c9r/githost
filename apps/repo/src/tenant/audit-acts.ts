// Who is making a change to access here (@githost/lib/audit): the request's caller, or, for what an
// event or a purge does, nobody and why. Every write to a table reach 0016's triggers watch runs in one
// of these, or it fails.
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as TenantAuth from "./tenant-auth.ts";
import type * as Tenant from "./tenant.ts";

/** Run `change` in a transaction, as the request's caller. */
function byCaller<T>(
  access: Tenant.ContextAccess,
  now: number,
  change: () => T,
  why?: Audit.Why,
): T {
  return AuditSql.act(
    access.context.storage,
    {
      actor: Audit.actorOfClaims(access.opened?.claims),
      admin: TenantAuth.isSiteAdmin(access),
      now,
      from: why === undefined ? undefined : { act: null, why },
    },
    change,
  );
}

/**
 * Run `change` in a transaction, following from something done elsewhere: by whom and in which act,
 * where it's known.
 */
function following<T>(
  context: Pick<Tenant.Context, "storage">,
  now: number,
  why: Audit.Why,
  change: () => T,
  cause: Audit.Cause | null = null,
): T {
  return AuditSql.act(
    context.storage,
    {
      actor: {
        by: cause?.by ?? null,
        through: cause?.through ?? null,
        login: null,
      },
      admin: cause?.admin,
      act: cause?.act,
      now,
      // What it's part of has the same act id, so there's no other act to name.
      from: { act: null, why },
    },
    change,
  );
}

/** Made here for an act nobody sent: an organization's founding, a repository's makers. */
const causeBy = (by: Audit.By): Audit.Cause => ({
  act: crypto.randomUUID(),
  by,
  admin: false,
  through: null,
});

export { byCaller, causeBy, following };
