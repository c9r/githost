// The account aspect's DO SQL: the Account row, one per object. Every statement touches that row.

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/domain-account/0001-initial.sql";
import type { Migration } from "../migrate";
import * as Account from "./account";

/** The account aspect's migrations, spread into the Domain's list. Append only. */
const accountMigrations: readonly Migration[] = [
  { aspect: "account", version: 1, name: "initial", sql: migration0001 },
];

const ACCOUNT_COLUMNS =
  "accountId, login, type, name, bio, siteAdmin, baseRole, ownerId, createdAt, revokedAt, retiredAt";

/**
 * The account, or undefined when this object was never constructed. A fresh object has no
 * tables yet, so the failing statement means the same as no row: the gate answers 404.
 */
function selectAccount(sql: SqlStorage): Account.Val | undefined {
  let row: Account.Row | undefined;
  try {
    row = sql
      .exec<Account.Row>("SELECT " + ACCOUNT_COLUMNS + " FROM Account")
      .toArray()[0];
  } catch {
    return undefined;
  }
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
      params.baseRole,
      params.ownerId,
      params.createdAt ?? Date.now(),
      params.revokedAt ?? null,
      params.retiredAt ?? null,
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
  if (update.baseRole !== undefined) {
    columns.push("baseRole = ?");
    values.push(update.baseRole);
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
