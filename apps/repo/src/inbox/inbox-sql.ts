// The inbox aspect's table: the entity row. Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/inbox/0001-inbox.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Inbox from "./inbox.ts";

const inboxMigrations: readonly Migration[] = [
  { aspect: "inbox", version: 1, name: "inbox", sql: migration0001 },
];

type InboxRow = {
  readonly accountId: number;
  readonly createdAt: number;
};

const COLUMNS = "account_id AS accountId, created_at AS createdAt";

/** The entity, undefined before construction. */
function selectInbox(sql: SqlStorage): Inbox.Val | undefined {
  return sql
    .exec<InboxRow>("SELECT " + COLUMNS + " FROM inbox LIMIT 1")
    .toArray()[0];
}

function insertInbox(sql: SqlStorage, ref: Inbox.Ref, now: number): Inbox.Val {
  return sql
    .exec<InboxRow>(
      "INSERT INTO inbox (account_id, created_at) VALUES (?, ?) RETURNING " +
        COLUMNS,
      ref.accountId,
      now,
    )
    .one();
}

export {
  inboxMigrations as migrations,
  insertInbox as insert,
  selectInbox as select,
};
