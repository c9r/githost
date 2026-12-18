// The claude aspect's DO SQL (migrations/claude/0001-initial.sql): the account's one sealed key.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/claude/0001-initial.sql";
import migration0002 from "../../migrations/claude/0002-token.sql";
import migration0003 from "../../migrations/claude/0003-login.sql";
import migration0004 from "../../migrations/claude/0004-no-login.sql";
import type * as Claude from "./claude.ts";

/** The claude aspect's migrations, spread into the Domain's list. Append only. */
const claudeMigrations: readonly Migration[] = [
  { aspect: "claude", version: 1, name: "initial", sql: migration0001 },
  { aspect: "claude", version: 2, name: "token", sql: migration0002 },
  { aspect: "claude", version: 3, name: "login", sql: migration0003 },
  { aspect: "claude", version: 4, name: "no-login", sql: migration0004 },
];

const COLUMNS = "accountId, box, kind, addedBy, addedAt";

function selectKey(
  sql: SqlStorage,
  accountId: number,
): Claude.KeyRow | undefined {
  return sql
    .exec<Claude.KeyRow>(
      "SELECT " + COLUMNS + " FROM ClaudeKey WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/** Keep a key, in place of the one before it. */
function upsertKey(sql: SqlStorage, key: Claude.KeyRow): Claude.KeyRow {
  return sql
    .exec<Claude.KeyRow>(
      "INSERT INTO ClaudeKey (" +
        COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
        "box = excluded.box, kind = excluded.kind, addedBy = excluded.addedBy, " +
        "addedAt = excluded.addedAt RETURNING " +
        COLUMNS,
      key.accountId,
      key.box,
      key.kind,
      key.addedBy,
      key.addedAt,
    )
    .one();
}

/** Forget the key; undefined when there was none. */
function deleteKey(
  sql: SqlStorage,
  accountId: number,
): Claude.KeyRow | undefined {
  return sql
    .exec<Claude.KeyRow>(
      "DELETE FROM ClaudeKey WHERE accountId = ? RETURNING " + COLUMNS,
      accountId,
    )
    .toArray()[0];
}

export { claudeMigrations as migrations, deleteKey, selectKey, upsertKey };
