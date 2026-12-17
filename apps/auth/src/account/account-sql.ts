// The account aspect's DO SQL: the Account row, one per object. Every statement touches that row.

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/account/0001-initial.sql";
import migration0002 from "../../migrations/account/0002-placeholder.sql";
import { hasTable, type Migration } from "@githost/lib/migrate";
import * as Account from "./account.ts";

/** The account aspect's migrations, spread into the Domain's list. Append only. */
const accountMigrations: readonly Migration[] = [
  { aspect: "account", version: 1, name: "initial", sql: migration0001 },
  { aspect: "account", version: 2, name: "placeholder", sql: migration0002 },
];

const ACCOUNT_COLUMNS =
  "accountId, login, type, name, bio, siteAdmin, ownerId, createdAt, revokedAt, retiredAt, placeholder";

/**
 * The account, or undefined when this object was never constructed: a fresh object has no Account
 * table, which the gate answers 404. Any other failure throws: a schema this code can't read (an
 * object not yet migrated, say) is a fault to see, never an account that doesn't exist.
 */
function selectAccount(sql: SqlStorage): Account.Val | undefined {
  if (!hasTable(sql, "Account")) return undefined;
  const row = sql
    .exec<Account.Row>("SELECT " + ACCOUNT_COLUMNS + " FROM Account")
    .toArray()[0];
  return row === undefined ? undefined : Account.fromRow(row);
}

function insertAccount(
  sql: SqlStorage,
  params: Account.Def & Partial<Account.Val>,
): Account.Val {
  const row = sql
    .exec<Account.Row>(
      "INSERT INTO Account (" +
        ACCOUNT_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        ACCOUNT_COLUMNS,
      params.accountId,
      params.login,
      params.type,
      params.name,
      params.bio ?? "",
      params.siteAdmin ? 1 : 0,
      params.ownerId,
      params.createdAt ?? Date.now(),
      params.revokedAt ?? null,
      params.retiredAt ?? null,
      params.placeholder === true ? 1 : 0,
    )
    .one();
  return Account.fromRow(row);
}

/**
 * Change the account's mutable fields. The id, login, type and owner are fixed (a rename is out of
 * scope, account-domain.md §6), so those fields of `update` are not read.
 */
function updateAccount(
  sql: SqlStorage,
  update: Account.Ref & Partial<Account.Val>,
): Account.Val {
  const columns: string[] = [];
  const values: (string | number | null)[] = [];
  if (update.name !== undefined) {
    columns.push("name = ?");
    values.push(update.name);
  }
  if (update.bio !== undefined) {
    columns.push("bio = ?");
    values.push(update.bio);
  }
  if (update.siteAdmin !== undefined) {
    columns.push("siteAdmin = ?");
    values.push(update.siteAdmin ? 1 : 0);
  }
  if (update.revokedAt !== undefined) {
    columns.push("revokedAt = ?");
    values.push(update.revokedAt);
  }
  if (update.retiredAt !== undefined) {
    columns.push("retiredAt = ?");
    values.push(update.retiredAt);
  }
  if (columns.length === 0) {
    const current = selectAccount(sql);
    if (current === undefined) throw new Error("account: no row to update");
    return current;
  }
  const row = sql
    .exec<Account.Row>(
      "UPDATE Account SET " +
        columns.join(", ") +
        " WHERE accountId = ? RETURNING " +
        ACCOUNT_COLUMNS,
      ...values,
      update.accountId,
    )
    .one();
  return Account.fromRow(row);
}

export {
  accountMigrations as migrations,
  selectAccount as select,
  insertAccount as insert,
  updateAccount as update,
};
