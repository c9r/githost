// `POST /audit/copies`: entries from the objects a purge empties (a repository, its keys), kept here
// with the owner, as they were written there (@githost/lib/audit-sql).
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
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

function keep(context: Tenant.Context, body: Json, now: number): void {
  const { origin, copies } = body;
  if (!isStr(origin) || !ORIGIN.test(origin))
    return contract("origin is an object's name, as r7");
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
