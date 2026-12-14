// The Inbox entity row (backend-sql): one per object, written once by construction.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/inbox-domain/inbox/0001-initial.sql";
import type { Migration } from "../migrate";
import type * as Inbox from "./inbox";

const inboxMigrations: readonly Migration[] = [
  { aspect: "inbox", version: 1, name: "initial", sql: migration0001 },
];

/**
 * Whether the entity table exists: an object never constructed has none. Reads sqlite_master,
 * which writes nothing, so asking constructs nothing (lead's review of Tenant piece 1, point 2:
 * catching every error as "no table" would read a broken migration as "never constructed").
 */
function hasInboxTable(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        "inbox",
      )
      .toArray().length > 0
  );
}

/** The entity row, or undefined on an object never constructed. */
function selectInbox(sql: SqlStorage): Inbox.Val | undefined {
  if (!hasInboxTable(sql)) return undefined;
  const cursor = sql.exec<Inbox.Row>(
    "SELECT accountId, login, createdAt FROM inbox",
  );
  return cursor.toArray()[0];
}

/** The entity row, written by construction. */
function insertInbox(
  sql: SqlStorage,
  params: Inbox.Def & Partial<Inbox.Val>,
): Inbox.Val {
  const cursor = sql.exec<Inbox.Row>(
    "INSERT INTO inbox (accountId, login, createdAt) " +
      "VALUES (?, ?, ?) " +
      "RETURNING accountId, login, createdAt",
    params.accountId,
    params.login,
    params.createdAt ?? Date.now(),
  );
  return cursor.one();
}

export {
  inboxMigrations as migrations,
  selectInbox as select,
  insertInbox as insert,
};
