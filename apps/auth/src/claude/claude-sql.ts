// The claude aspect's DO SQL (migrations/claude/0001-initial.sql): the account's one sealed key.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/claude/0001-initial.sql";
import migration0002 from "../../migrations/claude/0002-token.sql";
import migration0003 from "../../migrations/claude/0003-login.sql";
import migration0004 from "../../migrations/claude/0004-login-set.sql";
import type * as Claude from "./claude.ts";

/** The claude aspect's migrations, spread into the Domain's list. Append only. */
const claudeMigrations: readonly Migration[] = [
  { aspect: "claude", version: 1, name: "initial", sql: migration0001 },
  { aspect: "claude", version: 2, name: "token", sql: migration0002 },
  { aspect: "claude", version: 3, name: "login", sql: migration0003 },
  { aspect: "claude", version: 4, name: "login-set", sql: migration0004 },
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

const LOGIN_COLUMNS =
  "accountId, box, expiresAt, generation, setBy, setAt, holder, holderAgent, leaseUntil, updatedAt";

/** The owner's sign-in as kept, sealed (claude-login.md). */
function selectLogin(
  sql: SqlStorage,
  accountId: number,
): Claude.LoginRow | undefined {
  return sql
    .exec<Claude.LoginRow>(
      "SELECT " + LOGIN_COLUMNS + " FROM ClaudeLogin WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/** Keep the row as `row` says, whole: a login set, a refresh, a lease taken, renewed or let go. */
function putLogin(sql: SqlStorage, row: Claude.LoginRow): void {
  sql
    .exec(
      "INSERT INTO ClaudeLogin (" +
        LOGIN_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
        "box = excluded.box, expiresAt = excluded.expiresAt, generation = excluded.generation, " +
        "setBy = excluded.setBy, setAt = excluded.setAt, holder = excluded.holder, " +
        "holderAgent = excluded.holderAgent, leaseUntil = excluded.leaseUntil, updatedAt = excluded.updatedAt " +
        "RETURNING accountId",
      row.accountId,
      row.box,
      row.expiresAt,
      row.generation,
      row.setBy,
      row.setAt,
      row.holder,
      row.holderAgent,
      row.leaseUntil,
      row.updatedAt,
    )
    .toArray();
}

/** Forget the login: its person took it away. */
function deleteLogin(sql: SqlStorage, accountId: number): void {
  sql.exec("DELETE FROM ClaudeLogin WHERE accountId = ?", accountId);
}

/** Forget the starts given a login before `since`: none has called since. */
function forgetBoots(sql: SqlStorage, since: number): void {
  sql.exec("DELETE FROM ClaudeLoginBoot WHERE at < ?", since);
}

/** Whether `boot` was given a login: any generation, or `generation` alone. */
function bootGiven(
  sql: SqlStorage,
  boot: string,
  generation: number | undefined,
): boolean {
  return (
    (generation === undefined
      ? sql.exec("SELECT 1 FROM ClaudeLoginBoot WHERE boot = ?", boot)
      : sql.exec(
          "SELECT 1 FROM ClaudeLoginBoot WHERE boot = ? AND generation = ?",
          boot,
          generation,
        )
    ).toArray().length > 0
  );
}

/** Record `boot` as given `generation` at `at`. */
function insertBoot(
  sql: SqlStorage,
  boot: string,
  generation: number,
  at: number,
): void {
  sql.exec(
    "INSERT INTO ClaudeLoginBoot (boot, generation, at) VALUES (?, ?, ?)",
    boot,
    generation,
    at,
  );
}

/** `boot` called again at `at`: a start still alive is never forgotten (claude-login-ops BOOTS_KEPT_MS). */
function touchBoot(sql: SqlStorage, boot: string, at: number): void {
  sql.exec("UPDATE ClaudeLoginBoot SET at = ? WHERE boot = ?", at, boot);
}

export {
  bootGiven,
  forgetBoots,
  insertBoot,
  touchBoot,
  claudeMigrations as migrations,
  deleteKey,
  deleteLogin,
  putLogin,
  selectKey,
  selectLogin,
  upsertKey,
};
