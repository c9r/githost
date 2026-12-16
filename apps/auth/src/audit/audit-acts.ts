// Who is making a change to an account here (@githost/lib/audit): the request's caller, or, for what
// a queued step or another object's act does, who began it and why. An entry is written in the
// change's transaction, or the change fails; a copy of each goes to the account's home Tenant (its
// owner's for an agent: an organization's own for an organization's agent), where the organization
// and the timeline read it (program projects/platform/notebooks/audit-log.md).
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type * as Account from "../account/account.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as AuditActor from "./audit-actor.ts";

/** The account's home Tenant, where every entry's copy goes. */
const homesOf = (context: Account.Context): readonly number[] => [
  StreamOps.homeOf(context.entity),
];

/** What an act by the caller says beyond who: whether they act as a site administrator, and why. */
interface CallerAct {
  /** Found before the transaction (AccountOps.isSiteAdmin awaits); false unless they act as one. */
  readonly admin: boolean;
  readonly why: Audit.Why | null;
}

const PLAIN: CallerAct = { admin: false, why: null };

/** Run `change` in one transaction, as the request's caller; its copies queued with it. */
function byCaller<T>(
  access: Account.ContextAccess,
  now: number,
  change: () => T,
  act: CallerAct = PLAIN,
): T {
  const { context, caller } = access;
  return AuditSql.act(
    context.storage,
    {
      actor: Audit.actorOf(
        caller.kind === "claims" ? caller.opened : undefined,
      ),
      admin: act.admin,
      now,
      from: act.why === null ? undefined : { act: null, why: act.why },
      homes: homesOf(context),
    },
    () => {
      const result = change();
      AuditActor.queue(context.sql, now);
      return result;
    },
  );
}

/**
 * Run `change` in one transaction, following from an act begun elsewhere (another account's stop, a
 * budget spent): by whom and in which act, where it's known.
 */
function following<T>(
  context: Account.Context,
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
      homes: homesOf(context),
    },
    () => {
      const result = change();
      AuditActor.queue(context.sql, now);
      return result;
    },
  );
}

export type { CallerAct };
export { byCaller, following };
