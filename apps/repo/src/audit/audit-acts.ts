// Who is making a change to who can reach this repository (@githost/lib/audit). Each entry is kept
// here and copied to the owner's Tenant, since a purge empties this object: repo/delete waits until
// the copies have arrived (audit-actor.ts sends them).
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type * as Repo from "../repo/repo.ts";
import * as AuditActor from "./audit-actor.ts";

interface AuditActsParams {
  readonly now: number;
  readonly admin?: boolean | undefined;
  readonly from?: Audit.From | undefined;
  /** A transfer's: the new owner's Tenant, which has the transfer's own entries too. */
  readonly toTenant?: number | undefined;
}

function run<T>(
  context: Repo.Context,
  actor: Audit.Actor,
  params: AuditActsParams,
  change: () => T,
): T {
  const { tenantId } = context.entity;
  return AuditSql.act(
    context.storage,
    {
      actor,
      now: params.now,
      admin: params.admin,
      from: params.from,
      homes:
        params.toTenant === undefined
          ? [tenantId]
          : [tenantId, params.toTenant],
    },
    () => {
      const result = change();
      AuditActor.queue(context.sql, params.now);
      return result;
    },
  );
}

/** Run `change` in a transaction, as the request's caller. */
const byCaller = <T>(
  access: Repo.ContextAccess,
  params: AuditActsParams,
  change: () => T,
): T => run(access.context, Audit.actorOfClaims(access.claims), params, change);

/** Run `change` in a transaction, by nobody: what it followed from is in `params`. */
const byNobody = <T>(
  context: Repo.Context,
  params: AuditActsParams,
  change: () => T,
): T => run(context, Audit.NOBODY, params, change);

export { byCaller, byNobody };
