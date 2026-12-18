// The audit log's tables (audit.ts), in every object that holds access. `act` runs a change with who
// is making it in force; inside it, an entry comes from a trigger on the table that is the access, or
// from `entry`. With no act in force an entry can't be written, so the change fails.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import migration0001 from "../migrations/audit/0001-log.sql";
import type * as Audit from "./audit.ts";
import type { Migration } from "./migrate.ts";

const auditMigrations: readonly Migration[] = [
  { aspect: "audit", version: 1, name: "log", sql: migration0001 },
];

/** What an act says beyond who: all but the actor may be left out. */
interface AuditActParams {
  readonly actor: Audit.Actor;
  readonly now: number;
  readonly admin?: boolean | undefined;
  readonly from?: Audit.From | undefined;
  /** The act this is part of, when it came from another object. Undefined: a new one. */
  readonly act?: string | undefined;
  /**
   * The Tenants a copy of each entry goes to, in an object that can be purged: the owner's as it is
   * now, and for a transfer both. The object sends what's in `selectOut`, and its purge waits for
   * `drained`.
   */
  readonly homes?: readonly number[] | undefined;
}

/**
 * Run `change` in one transaction with this act in force. Inside another act it's part of that one:
 * the outer says who.
 */
function actAudited<T>(
  storage: DurableObjectStorage,
  params: AuditActParams,
  change: () => T,
): T {
  const { sql } = storage;
  return storage.transactionSync(() => {
    if (sql.exec("SELECT 1 FROM audit_act").toArray().length > 0)
      return change();
    const { by, through, login } = params.actor;
    const head: Audit.Act = {
      v: 1,
      act: params.act ?? crypto.randomUUID(),
      at: params.now,
      by,
      admin: params.admin ?? false,
      through,
      from: params.from ?? null,
    };
    sql.exec(
      "INSERT INTO audit_act (id, head, homes) VALUES (1, ?, ?)",
      JSON.stringify(head),
      JSON.stringify([...new Set(params.homes ?? [])]),
    );
    if (by !== null && login !== null)
      noteAuditName(sql, "account", by.id, login, params.now);
    const result = change();
    sql.exec("DELETE FROM audit_act");
    return result;
  });
}

/** The act in force, to go with the work it causes elsewhere; null outside one. */
function currentCause(sql: SqlStorage): Audit.Cause | null {
  const row = sql
    .exec<{ readonly head: string }>("SELECT head FROM audit_act")
    .toArray()[0];
  if (row === undefined) return null;
  // Written by actAudited.
  const { act, by, admin, through } = JSON.parse(row.head) as Audit.Act;
  return { act, by, admin, through };
}

/** Write an entry under the act in force; throws when there is none. */
function insertAuditEntry(sql: SqlStorage, def: Audit.Def): void {
  sql.exec(
    "INSERT INTO audit_entry (what, who_kind, who_id, on_kind, on_id, before, after) " +
      "VALUES (?, ?, json_extract(?, '$'), ?, json_extract(?, '$'), ?, ?)",
    def.what,
    // An id goes as JSON: a number is bound as a real, and would be written as 5.0.
    def.who?.kind ?? null,
    def.who === null ? null : JSON.stringify(def.who.id),
    def.on.kind,
    JSON.stringify(def.on.id),
    def.before === null ? null : JSON.stringify(def.before),
    def.after === null ? null : JSON.stringify(def.after),
  );
}

/** Say what `id` is called now. The same name again changes nothing. */
function noteAuditName(
  sql: SqlStorage,
  kind: Audit.Named,
  id: number | string,
  name: string,
  now: number,
): void {
  sql.exec(
    "INSERT INTO audit_name (kind, id, name, at) VALUES (?, ?, ?, ?)",
    kind,
    // As text: a number is bound as a real, and would be kept as 5.0.
    String(id),
    name,
    now,
  );
}

/** Remove every name `id` had, leaving when and why. Its entries stay. */
function removeAuditNames(
  sql: SqlStorage,
  kind: Audit.Named,
  id: number | string,
  why: "account-deleted",
  now: number,
): void {
  sql.exec(
    "UPDATE audit_names SET name = NULL, gone_at = ?, gone_why = ? WHERE kind = ? AND id = ? AND name IS NOT NULL",
    now,
    why,
    kind,
    String(id),
  );
}

interface AuditRow {
  readonly seq: number;
  readonly entry: Audit.Entry;
}

/** Entries after `after`, oldest first, at most `limit`. */
function selectAuditAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): AuditRow[] {
  return sql
    .exec<{ readonly seq: number; readonly entry: string }>(
      "SELECT seq, entry FROM audit_log WHERE seq > ? ORDER BY seq LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => ({
      seq: r.seq,
      // Written by the audit_entry trigger from an Act and a Def.
      entry: JSON.parse(r.entry) as Audit.Entry,
    }));
}

/**
 * The latest entry of `what` on `on` that took something away (its `after` is null), this object's own: by the
 * index on `on`, newest first, so it reads that thing's entries back only as far as the last one.
 */
function selectLastEnded(
  sql: SqlStorage,
  on: Audit.On,
  what: Audit.What,
): Audit.Entry | undefined {
  const row = sql
    .exec<{ readonly entry: string }>(
      "SELECT entry FROM audit_log WHERE json_extract(entry, '$.on.kind') = ? " +
        "AND json_extract(entry, '$.on.id') = ? AND origin IS NULL " +
        "AND json_extract(entry, '$.what') = ? AND json_type(entry, '$.after') = 'null' " +
        "ORDER BY seq DESC LIMIT 1",
      on.kind,
      on.id,
      what,
    )
    .toArray()[0];
  return row === undefined ? undefined : (JSON.parse(row.entry) as Audit.Entry);
}

/** A page's entries, at most. */
const MAX_PAGE = 100;
/** The rows one page reads, at most, filtered or not: a filter that matches little gives a short page and `next`. */
const PAGE_SCAN = 1000;

interface AuditPageQuery {
  /** Entries before this seq; undefined: from the newest. */
  readonly before: number | undefined;
  readonly limit: number;
  /** Only this kind of change. */
  readonly what: string | undefined;
  /** Only what followed from this (`from.why`), as `repository-made`. */
  readonly why: string | undefined;
}

/**
 * A page of entries, newest first, with the names each needs. It reads at most PAGE_SCAN rows, so a
 * filter that matches few answers a short page, and `next` says where to read on.
 */
function selectAuditPage(sql: SqlStorage, q: AuditPageQuery): Audit.Page {
  const limit = Math.max(1, Math.min(q.limit, MAX_PAGE));
  const rows = sql
    .exec<{
      readonly seq: number;
      readonly origin: string | null;
      readonly entry: string;
    }>(
      "SELECT seq, origin, entry FROM audit_log WHERE seq < ? ORDER BY seq DESC LIMIT ?",
      q.before ?? Number.MAX_SAFE_INTEGER,
      PAGE_SCAN,
    )
    .toArray();
  const entries: Audit.Listed[] = [];
  let last: number | undefined;
  for (const r of rows) {
    last = r.seq;
    // Written by the audit_entry trigger, or kept as sent by insertCopy.
    const entry = JSON.parse(r.entry) as Audit.Entry;
    if (
      (q.what === undefined || entry.what === q.what) &&
      (q.why === undefined || entry.from?.why === q.why)
    ) {
      const repoId =
        entry.on.kind === "repository" ? Number(entry.on.id) : undefined;
      entries.push({
        seq: r.seq,
        origin: r.origin,
        entry,
        names: accountsNamed(sql, entry),
        teams: teamsNamed(sql, entry),
        repository:
          repoId === undefined
            ? null
            : selectAuditName(sql, "repository", repoId, entry.at),
      });
      if (entries.length === limit) break;
    }
  }
  if (last === undefined) return { entries, next: null };
  const more =
    sql.exec("SELECT 1 FROM audit_log WHERE seq < ? LIMIT 1", last).toArray()
      .length > 0;
  return { entries, next: more ? last : null };
}

/** Copies one call carries, at most. */
const MAX_COPIES = 100;

/** The accounts `entry` names, with what each was called then. */
function accountsNamed(
  sql: SqlStorage,
  entry: Audit.Entry,
): Audit.NamedAccount[] {
  const ids = new Set(auditAccountIds(entry));
  return [...ids].flatMap((id) => {
    const name =
      id === undefined ? null : selectAuditName(sql, "account", id, entry.at);
    return id === undefined || name === null ? [] : [{ id, name }];
  });
}

/** The accounts an entry names: who did it, whose access, and an account or agent it's on. */
function auditAccountIds(entry: Audit.Entry): number[] {
  const ids = [
    entry.by?.id,
    entry.who?.kind === "account" ? Number(entry.who.id) : undefined,
    entry.on.kind === "account" || entry.on.kind === "agent"
      ? Number(entry.on.id)
      : undefined,
    // Who gave or saved what stood (a key's `givenBy`, `savedBy`): an account's id.
    ...[entry.before, entry.after].flatMap((state) =>
      state === null
        ? []
        : Object.entries(state).flatMap(([k, v]) =>
            k.endsWith("By") && typeof v === "number" ? [v] : [],
          ),
    ),
  ];
  return ids.filter(
    (id): id is number => id !== undefined && Number.isSafeInteger(id),
  );
}

/** The teams an entry names, as `who` or `on`. */
function auditTeamIds(entry: Audit.Entry): number[] {
  const ids = [
    entry.who?.kind === "team" ? Number(entry.who.id) : undefined,
    entry.on.kind === "team" ? Number(entry.on.id) : undefined,
  ];
  return ids.filter(
    (id): id is number => id !== undefined && Number.isSafeInteger(id),
  );
}

/** The teams `entry` names, with what each was called then, where a name was noted. */
function teamsNamed(sql: SqlStorage, entry: Audit.Entry): Audit.NamedAccount[] {
  return [...new Set(auditTeamIds(entry))].flatMap((id) => {
    const name = selectAuditName(sql, "team", id, entry.at);
    return name === null ? [] : [{ id, name }];
  });
}

/** The oldest copies still to send, at most `limit`, all for one Tenant. */
function selectAuditOut(sql: SqlStorage, limit: number): Audit.Copy[] {
  return sql
    .exec<{
      readonly seq: number;
      readonly home: number;
      readonly entry: string;
    }>(
      "SELECT o.seq, o.home, l.entry FROM audit_out o JOIN audit_log l ON l.seq = o.seq " +
        "WHERE o.home = (SELECT home FROM audit_out ORDER BY seq, home LIMIT 1) ORDER BY o.seq LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({
      ...r,
      names: accountsNamed(sql, JSON.parse(r.entry) as Audit.Entry),
    }));
}

/** `home` has its copies up to `seq`. */
function ackAuditOut(sql: SqlStorage, home: number, seq: number): void {
  sql.exec("DELETE FROM audit_out WHERE home = ? AND seq <= ?", home, seq);
}

/** Whether every copy has arrived: what a purge waits for. */
function auditDrained(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM audit_out LIMIT 1").toArray().length === 0;
}

/** Whether this object has, or had and removed, a name for account `id`. */
function selectAuditNamed(sql: SqlStorage, id: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM audit_names WHERE kind = 'account' AND id = ? LIMIT 1",
        String(id),
      )
      .toArray().length > 0
  );
}

/** Keep a copy from the object `origin`. One that's here already changes nothing. */
function insertAuditCopy(
  sql: SqlStorage,
  origin: string,
  copy: Omit<Audit.Copy, "home">,
  now: number,
): void {
  // Only for an account this object has no name for: what it heard itself is dated better.
  for (const { id, name } of copy.names)
    if (!selectAuditNamed(sql, id))
      noteAuditName(sql, "account", id, name, now);
  sql.exec(
    "INSERT INTO audit_log (origin, origin_seq, entry) VALUES (?, ?, ?) ON CONFLICT (origin, origin_seq) DO NOTHING",
    origin,
    copy.seq,
    copy.entry,
  );
}

/** What `id` was called at `at`; its first known name for a time before that. Null: not known, or removed. */
function selectAuditName(
  sql: SqlStorage,
  kind: Audit.Named,
  id: number | string,
  at: number,
): string | null {
  return (
    sql
      .exec<{ readonly name: string | null }>(
        "SELECT name FROM audit_names WHERE kind = ? AND id = ? ORDER BY since <= ? DESC, " +
          "CASE WHEN since <= ? THEN -since ELSE since END, rowid DESC LIMIT 1",
        kind,
        String(id),
        at,
        at,
      )
      .toArray()[0]?.name ?? null
  );
}

export type {
  AuditActParams as ActParams,
  AuditRow as Row,
  AuditPageQuery as PageQuery,
};
export {
  MAX_COPIES,
  auditAccountIds as accountIds,
  auditTeamIds as teamIds,
  auditMigrations as migrations,
  actAudited as act,
  currentCause,
  insertAuditEntry as entry,
  noteAuditName as noteName,
  removeAuditNames as removeNames,
  MAX_PAGE,
  selectAuditAfter as selectAfter,
  selectAuditPage as selectPage,
  selectLastEnded as lastEnded,
  selectAuditOut as selectOut,
  ackAuditOut as ackOut,
  auditDrained as drained,
  insertAuditCopy as insertCopy,
  selectAuditName as nameAt,
};
