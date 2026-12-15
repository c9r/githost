// The inbox aspect's table: the entity row. Only this module writes it.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/inbox/0001-inbox.sql";
import migration0002 from "../../migrations/inbox/0002-retired.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Inbox from "./inbox.ts";

const inboxMigrations: readonly Migration[] = [
  { aspect: "inbox", version: 1, name: "inbox", sql: migration0001 },
  { aspect: "inbox", version: 2, name: "retired", sql: migration0002 },
];

type InboxRow = {
  readonly accountId: number;
  readonly createdAt: number;
  readonly retiredAt: number | null;
};

const COLUMNS =
  "account_id AS accountId, created_at AS createdAt, retired_at AS retiredAt";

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

/** The agent is retired, as of the first time it's said. */
function retireInbox(sql: SqlStorage, at: number): void {
  sql
    .exec(
      "UPDATE inbox SET retired_at = ? WHERE retired_at IS NULL RETURNING account_id",
      at,
    )
    .toArray();
}

export {
  retireInbox as retire,
  inboxMigrations as migrations,
  insertInbox as insert,
  selectInbox as select,
};
