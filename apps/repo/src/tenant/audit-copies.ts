// `POST /audit/copies`: entries from the objects a purge empties (a repository, its keys) and from
// its agents' Accounts, kept here with the owner, as they were written there (@githost/lib/audit-sql).
// What was said with an entry on an agent (its words) is kept beside it, in the timeline's act_words.
import * as AuditLib from "@githost/lib/audit";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as TimelineSql from "./timeline/timeline-sql.ts";
import type * as Tenant from "./tenant.ts";
import { contract, isInt, isObject, isStr, type Json } from "./tenant-parse.ts";

const ORIGIN = /^[a-z]\d{1,16}$/;

const isNamed = (v: unknown): v is Audit.NamedAccount =>
  isObject(v) && isInt(v["id"]) && isStr(v["name"]);

const isWords = (v: unknown): v is Audit.Words =>
  isObject(v) &&
  AuditLib.WORDS_KINDS.some((k) => k === v["kind"]) &&
  isStr(v["text"]) &&
  new TextEncoder().encode(v["text"]).length <= AuditLib.MAX_WORDS;

const SHAPE = "A copy is {seq, entry, names, words}";

function parseCopy(v: unknown): Audit.CopiesBody["copies"][number] {
  if (!isObject(v)) return contract(SHAPE);
  const { seq, entry, names } = v;
  // An older sender has no words.
  const words = v["words"] ?? [];
  if (
    !isInt(seq) ||
    !isStr(entry) ||
    !Array.isArray(names) ||
    !names.every(isNamed) ||
    !Array.isArray(words) ||
    !words.every(isWords)
  )
    return contract(SHAPE);
  return { seq, entry, names, words };
}

/** The act and agent an entry's words belong to; null for an entry that isn't on an agent. */
function agentAct(entry: string): { act: string; agentId: number } | null {
  const e: unknown = JSON.parse(entry);
  if (!isObject(e) || !isStr(e["act"]) || !isObject(e["on"])) return null;
  const on = e["on"];
  return on["kind"] === "agent" && isInt(on["id"])
    ? { act: e["act"], agentId: on["id"] }
    : null;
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
    for (const copy of parsed) {
      AuditSql.insertCopy(context.sql, origin, copy, now);
      const of = copy.words.length === 0 ? null : agentAct(copy.entry);
      if (of !== null)
        for (const w of copy.words)
          TimelineSql.insertWords(
            context.sql,
            of.act,
            of.agentId,
            w.kind,
            w.text,
          );
    }
  });
}

export { keep };
