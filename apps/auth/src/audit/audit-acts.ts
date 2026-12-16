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

/** The account itself, signed in: what it does with its own credential. */
function selfActor(entity: Account.Val): Audit.Actor {
  return {
    by: {
      kind: entity.type === "Bot" ? "agent" : "user",
      id: entity.accountId,
      owner: entity.type === "Bot" ? entity.ownerId : null,
      chain: [],
    },
    through: { kind: "signed-in", id: null, session: null },
    login: entity.login,
  };
}

/**
 * Who the audit log says acts: the seal's principal; for a raw credential (the account's own, which
 * the route checks before it acts), this account, signed in; nobody for anonymous work.
 */
function actorOf(access: Account.ContextAccess): Audit.Actor {
  const { caller, context } = access;
  if (caller.kind === "claims") return Audit.actorOf(caller.opened);
  if (caller.kind === "anonymous") return Audit.NOBODY;
  return selfActor(context.entity);
}

/** An act: who, when, and what else it says. */
interface ActParams {
  readonly actor: Audit.Actor;
  readonly now: number;
  readonly admin?: boolean | undefined;
  readonly from?: Audit.From | undefined;
  /** The act this is part of (a rotation's two halves, another object's). Undefined: a new one. */
  readonly act?: string | undefined;
}

/** Run `change` in one transaction with this act in force; its copies queued with it. The one way auth runs an act. */
function act<T>(
  context: Account.Context,
  params: ActParams,
  change: () => T,
): T {
  return AuditSql.act(
    context.storage,
    { ...params, homes: homesOf(context) },
    () => {
      const result = change();
      AuditActor.queue(context.sql, params.now);
      return result;
    },
  );
}

/** Run `change` in one transaction, as the request's caller; its copies queued with it. */
function byCaller<T>(
  access: Account.ContextAccess,
  now: number,
  change: () => T,
  given: CallerAct = PLAIN,
): T {
  return act(
    access.context,
    {
      actor: actorOf(access),
      now,
      admin: given.admin,
      from: given.why === null ? undefined : { act: null, why: given.why },
    },
    change,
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
  return act(
    context,
    {
      actor: {
        by: cause?.by ?? null,
        through: cause?.through ?? null,
        login: null,
      },
      now,
      admin: cause?.admin,
      act: cause?.act,
      // What it's part of has the same act id, so there's no other act to name.
      from: { act: null, why },
    },
    change,
  );
}

export type { ActParams, CallerAct };
export { act, actorOf, byCaller, following, selfActor };
