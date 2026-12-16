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
      actor: Audit.actorOf(access.opened),
      admin: TenantAuth.isSiteAdmin(access),
      now,
      from: why === undefined ? undefined : { act: null, why },
    },
    change,
  );
}

/** Run `change` in a transaction, following from something done elsewhere: by `by`, where it's known. */
function following<T>(
  context: Pick<Tenant.Context, "storage">,
  now: number,
  why: Audit.Why,
  change: () => T,
  by: Audit.By | null = null,
): T {
  return AuditSql.act(
    context.storage,
    { actor: { ...Audit.NOBODY, by }, now, from: { act: null, why } },
    change,
  );
}

export { byCaller, following };
