// `POST /audit/copies`: entries from the objects a purge empties (a repository, its keys), kept here
// with the owner, as they were written there (@githost/lib/audit-sql).
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as DirectorySql from "./directory/directory-sql.ts";
import type * as Tenant from "./tenant.ts";
import { contract, isInt, isObject, isStr, type Json } from "./tenant-parse.ts";

const ORIGIN = /^[a-z]\d{1,16}$/;

const isNamed = (v: unknown): v is Audit.NamedAccount =>
  isObject(v) && isInt(v["id"]) && isStr(v["name"]);

function parseCopy(v: unknown): Audit.CopiesBody["copies"][number] {
  if (!isObject(v)) return contract("A copy is {seq, entry, names}");
  const { seq, entry, names } = v;
  if (
    !isInt(seq) ||
    !isStr(entry) ||
    !Array.isArray(names) ||
    !names.every(isNamed)
  )
    return contract("A copy is {seq, entry, names}");
  return { seq, entry, names };
}

const forbidden = (message: string): never => {
  throw new HttpError({ status: 403, type: "forbidden", message });
};

/**
 * Whether account `id`'s home is this Tenant: it is the Tenant's own account (the person or the
 * organization), an agent this Tenant owns, or one whose copies it has kept already (an agent
 * deleted since leaves no account row, and its last copies still come). All local reads.
 */
function homedHere(context: Tenant.Context, id: number): boolean {
  if (id === context.entity.tenantId) return true;
  if (
    DirectorySql.selectAccount(context.sql, id)?.ownerId ===
    context.entity.tenantId
  )
    return true;
  return (
    context.sql
      .exec(
        "SELECT 1 FROM audit_log WHERE origin = ? LIMIT 1",
        "a" + String(id),
      )
      .toArray().length > 0
  );
}

/**
 * Keep the copies `body` carries. Account origins (`a<id>`) are auth's alone: auth speaks only for
 * the Account it acts for, homed here, so one Account's copies can't pass for another's or land in
 * another Tenant's log; and repo's objects never send one. An agent's first copies can beat the
 * stream that tells this Tenant it was made: refused, they're sent again with backoff.
 */
function keep(access: Tenant.ContextAccess, body: Json, now: number): void {
  const { context } = access;
  const { origin, copies } = body;
  if (!isStr(origin) || !ORIGIN.test(origin))
    return contract("origin is an object's name, as r7");
  const o = access.opened;
  if (o?.iss === "auth") {
    if (
      o.claims.kind !== "service" ||
      o.claims.acting.kind !== "for" ||
      origin !== "a" + String(o.claims.acting.id)
    )
      forbidden("auth sends an Account's own copies, as a<the id it acts for>");
    else if (!homedHere(context, o.claims.acting.id))
      forbidden(
        "This Tenant isn't account " + String(o.claims.acting.id) + "'s home",
      );
  } else if (origin.startsWith("a"))
    forbidden("An Account's copies come from auth");
  if (!Array.isArray(copies) || copies.length > AuditSql.MAX_COPIES)
    return contract(
      "copies is a list of at most " + String(AuditSql.MAX_COPIES),
    );
  const parsed = copies.map(parseCopy);
  context.storage.transactionSync(() => {
    for (const copy of parsed)
      AuditSql.insertCopy(context.sql, origin, copy, now);
  });
}

export { keep };
