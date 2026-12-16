// The keys Domain's SQL for a repository's export and restore (program#364; keys-export.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Keys from "./keys.ts";

type UserRow = {
  readonly number: number;
  readonly agentId: number;
  readonly fromId: number;
  readonly ownerId: number;
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
  readonly mayPassOn: number;
};

/** Where a page of givings ends: the last row's key, in the table's own order. */
interface UserCursor {
  readonly number: number;
  readonly agentId: number;
  readonly fromId: number;
}

/** A page of givings, in key order, after `after`'s. */
function selectUsersPage(
  sql: SqlStorage,
  after: UserCursor,
  limit: number,
): readonly UserRow[] {
  return sql
    .exec<UserRow>(
      "SELECT number, agent_id AS agentId, from_id AS fromId, owner_id AS ownerId, given_by AS givenBy, " +
        "given_at AS givenAt, until, may_pass_on AS mayPassOn FROM keys_users " +
        "WHERE (number, agent_id, from_id) > (?, ?, ?) ORDER BY number, agent_id, from_id LIMIT ?",
      after.number,
      after.agentId,
      after.fromId,
      limit,
    )
    .toArray();
}

type UsedRow = Omit<Keys.Used, "by"> & {
  readonly row: number;
  readonly number: number;
  readonly kind: "agent" | "job";
  readonly id: number;
};

/** A page of the record of use, in row order, after row `after`. */
function selectUsedPage(
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly UsedRow[] {
  return sql
    .exec<UsedRow>(
      "SELECT rowid AS row, number, who_kind AS kind, who_id AS id, hour, host, call, sent, refused, " +
        "last_at AS lastAt, last_sent_at AS lastSentAt, why FROM keys_used WHERE rowid > ? " +
        "ORDER BY rowid LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/** A restored key, its box as it was sealed, under `sealedAs`. */
function insertRestored(
  sql: SqlStorage,
  key: Keys.ExportedKey<number>,
  sealedAs: string,
): void {
  sql
    .exec(
      "INSERT INTO keys_saved (number, name, about, box, place, shape, version, saved_by, saved_at, " +
        "changed_by, changed_at, sent_despite, sealed_as) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "RETURNING number",
      key.number,
      key.name,
      key.about,
      key.box,
      JSON.stringify(key.place),
      JSON.stringify(key.shape),
      key.version,
      key.savedBy,
      key.savedAt,
      key.changedBy,
      key.changedAt,
      key.sentDespite,
      sealedAs,
    )
    .toArray();
}

/** The key here with this number or name: whether it was restored (`sealed_as`), when there is one. */
function selectClash(
  sql: SqlStorage,
  number: number,
  name: string,
): readonly { readonly number: number; readonly restored: number }[] {
  return sql
    .exec<{ readonly number: number; readonly restored: number }>(
      "SELECT number, sealed_as IS NOT NULL AS restored FROM keys_saved WHERE number = ? OR name = ?",
      number,
      name,
    )
    .toArray();
}

/** The numbers of the keys here that were restored and not saved again since. */
function selectRestoredNumbers(sql: SqlStorage): Set<number> {
  return new Set(
    sql
      .exec<{ readonly number: number }>(
        "SELECT number FROM keys_saved WHERE sealed_as IS NOT NULL",
      )
      .toArray()
      .map((r) => r.number),
  );
}

/** A key's next number stays past every key restored. */
function raiseNext(sql: SqlStorage, past: number): void {
  sql
    .exec(
      "UPDATE keys_home SET next = max(next, ?) WHERE one = 1 RETURNING one",
      past + 1,
    )
    .toArray();
}

/** A row of the record of use as it was: a retried page writes it again, never twice. */
function putUsed(sql: SqlStorage, used: Keys.ExportedUse<number>): void {
  sql
    .exec(
      "INSERT INTO keys_used (number, who_kind, who_id, hour, host, call, sent, refused, last_at, last_sent_at, why) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (number, who_kind, who_id, hour, host, call) DO UPDATE SET sent = excluded.sent, " +
        "refused = excluded.refused, last_at = excluded.last_at, last_sent_at = excluded.last_sent_at, " +
        "why = excluded.why RETURNING number",
      used.number,
      used.by.kind,
      used.by.id,
      used.hour,
      used.host,
      used.call,
      used.sent,
      used.refused,
      used.lastAt,
      used.lastSentAt,
      used.why,
    )
    .toArray();
}

/** Each key sent on despite a warning, by number: the service its value looked like the key of. */
function selectSentDespite(sql: SqlStorage): Map<number, string> {
  return new Map(
    sql
      .exec<{ readonly number: number; readonly despite: string }>(
        "SELECT number, sent_despite AS despite FROM keys_saved WHERE sent_despite IS NOT NULL",
      )
      .toArray()
      .map((r) => [r.number, r.despite]),
  );
}

export type { UserCursor, UserRow };
export {
  insertRestored,
  putUsed,
  raiseNext,
  selectClash,
  selectRestoredNumbers,
  selectSentDespite,
  selectUsedPage,
  selectUsersPage,
};
