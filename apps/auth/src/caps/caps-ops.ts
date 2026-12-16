// The caps aspect's ops: each cap in force for this account, and a site administrator's change to
// one, kept with who made it. A change to the repository cap reaches the account's Tenant on the
// stream (`account/caps`), acked before the change answers, as a plan's limits do.

import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import { signInRequired } from "../route-guard.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as StreamSql from "../stream/stream-sql.ts";
import * as Caps from "./caps.ts";
import * as CapsSql from "./caps-sql.ts";

/** The cap in force for this account: an administrator's, or the default. */
function capOf(context: Account.Context, name: Caps.Name): number {
  return (
    CapsSql.selectCap(context.sql, context.entity.accountId, name) ??
    Caps.DEFAULTS[name]
  );
}

/** Every cap, and the latest changes. */
function view(context: Account.Context): Caps.View {
  const { sql, entity } = context;
  const own = CapsSql.selectCaps(sql, entity.accountId);
  const changes = CapsSql.selectChanges(
    sql,
    entity.accountId,
    Caps.MAX_CHANGES,
  );
  const entry = (name: Caps.Name): Caps.Entry => ({
    cap: own.get(name) ?? Caps.DEFAULTS[name],
    default: Caps.DEFAULTS[name],
    changed: CapsSql.selectLastChange(sql, entity.accountId, name) ?? null,
  });
  return {
    caps: {
      organizations: entry("organizations"),
      agents: entry("agents"),
      tokens: entry("tokens"),
      runners: entry("runners"),
      repositories: entry("repositories"),
      requests: entry("requests"),
    },
    changes,
  };
}

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** PUT /caps's body: 422 on anything else, naming the field. */
function parseSet(body: unknown): Caps.Set {
  if (!AccountOps.isRecord(body) || !AccountOps.isRecord(body["caps"]))
    throw invalid(
      "Expected {caps: {" + Caps.CAP_NAMES.join("?, ") + "?}, reason?}",
    );
  const raw = body["caps"];
  const caps: Partial<Record<Caps.Name, number | null>> = {};
  for (const [name, value] of Object.entries(raw)) {
    // A name misspelled is refused, never silently left at the default.
    if (!Caps.isCapName(name))
      throw invalid(
        "caps has no " + name + "; use " + Caps.CAP_NAMES.join(", "),
      );
    const ceiling = Caps.CEILINGS[name];
    if (
      value !== null &&
      (typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > ceiling)
    )
      throw invalid(
        "caps." +
          name +
          ": a whole number from 1 to " +
          String(ceiling) +
          ", or null for the default (" +
          String(Caps.DEFAULTS[name]) +
          ")",
      );
    caps[name] = value;
  }
  if (Object.keys(caps).length === 0)
    throw invalid("caps names none: give at least one");
  const reason = body["reason"];
  if (reason !== undefined && reason !== null && typeof reason !== "string")
    throw invalid("reason: a string");
  return {
    caps,
    reason:
      typeof reason === "string" && reason !== ""
        ? reason.slice(0, Caps.MAX_REASON)
        : null,
  };
}

/**
 * Change caps: a site administrator, in a web session they signed in to themselves, so neither a
 * token (an agent's or their own) nor a service's claim changes one. Each change is kept with who
 * made it. An agent has none of its own: what it makes counts against its owner's (422). A change
 * to the repository cap reaches the Tenant before this answers; 503 when it hasn't yet, with the
 * change kept and its delivery queued.
 */
async function setCaps(
  access: Account.ContextAccess,
  set: Caps.Set,
): Promise<Caps.View> {
  const principal = AccountOps.principalOf(access);
  if (
    principal === undefined ||
    principal.kind !== "user" ||
    principal.credential.kind !== "signed-in"
  )
    throw signInRequired(
      "A limit is raised by a site administrator signed in to githost themselves.",
    );
  if (!(await AccountOps.isSiteAdmin(access)))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Must be a site administrator",
    });
  const { context } = access;
  const { entity, sql } = context;
  if (entity.type === "Bot")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message:
        "An agent has no caps of its own: what it makes counts against its owner's",
    });
  const now = Date.now();
  for (const name of Caps.CAP_NAMES) {
    const cap = set.caps[name];
    if (cap === undefined) continue;
    CapsSql.insertChange(sql, entity.accountId, {
      name,
      cap,
      byId: principal.id,
      byLogin: principal.login,
      reason: set.reason,
      at: now,
    });
  }
  if (set.caps.repositories !== undefined) {
    const seq = StreamOps.record(
      context,
      {
        type: "account/caps",
        accountId: entity.accountId,
        repositories: capOf(context, "repositories"),
      },
      now,
    );
    await StreamOps.deliverNow(context, access.rid);
    if (StreamSql.selectCursor(sql).acked < seq)
      throw new HttpError({
        status: 503,
        type: "caps-pending",
        message:
          "The caps are set; the repository cap reaches the account's Tenant shortly",
        retryAfter: 5,
      });
  }
  return view(context);
}

/** May the caller read this account's caps? Itself, a site administrator, or auth's own service. */
async function requireReader(access: Account.ContextAccess): Promise<void> {
  const { caller } = access;
  if (
    caller.kind === "claims" &&
    caller.opened.iss === "auth" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "caps"
  )
    return;
  if (AccountOps.isSelf(access)) return;
  if (await AccountOps.isSiteAdmin(access)) return;
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: "An account's caps are its own and a site administrator's to read",
  });
}

export { capOf, parseSet, requireReader, setCaps, view };
