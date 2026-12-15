// The ci aspect's secrets, variables and sealed-box key (migration ci 14). Only ci-secrets-ops
// writes them. A secret's value here is always sealed (webhooks-seal.ts); nothing here opens it.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Ci from "./ci.ts";

type Row = {
  readonly name: string;
  readonly value: string;
  readonly created_at: number;
  readonly updated_at: number;
};

const secretOf = (r: Row): Ci.SecretVal => ({
  name: r.name,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const variableOf = (r: Row): Ci.VariableVal => ({
  name: r.name,
  value: r.value,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function selectKey(sql: SqlStorage): Ci.SecretsKeyRow | undefined {
  const [row] = sql
    .exec<{ key_id: string; public_key: string; private_key: string }>(
      "SELECT key_id, public_key, private_key FROM ci_secrets_key WHERE one = 1",
    )
    .toArray();
  return row === undefined
    ? undefined
    : {
        keyId: row.key_id,
        publicKey: row.public_key,
        privateKey: row.private_key,
      };
}

function putKey(sql: SqlStorage, key: Ci.SecretsKeyRow): void {
  sql.exec(
    "INSERT INTO ci_secrets_key (one, key_id, public_key, private_key) VALUES (1, ?, ?, ?) ON CONFLICT (one) DO UPDATE SET key_id = excluded.key_id, public_key = excluded.public_key, private_key = excluded.private_key",
    key.keyId,
    key.publicKey,
    key.privateKey,
  );
}

function selectSecret(sql: SqlStorage, name: string): Ci.SecretVal | undefined {
  const [row] = sql
    .exec<Row>("SELECT * FROM ci_secrets WHERE name = ?", name)
    .toArray();
  return row === undefined ? undefined : secretOf(row);
}

function selectSecrets(
  sql: SqlStorage,
  limit: number,
  offset: number,
): Ci.SecretVal[] {
  return sql
    .exec<Row>(
      "SELECT * FROM ci_secrets ORDER BY name LIMIT ? OFFSET ?",
      limit,
      offset,
    )
    .toArray()
    .map(secretOf);
}

/** At most `limit` secrets as stored (sealed), for a run's answer. */
function selectSealed(
  sql: SqlStorage,
  limit: number,
): { readonly name: string; readonly value: string }[] {
  return sql
    .exec<{ name: string; value: string }>(
      "SELECT name, value FROM ci_secrets ORDER BY name LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({ name: r.name, value: r.value }));
}

const countOf = (
  sql: SqlStorage,
  table: "ci_secrets" | "ci_variables",
): number =>
  sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;

const countSecrets = (sql: SqlStorage): number => countOf(sql, "ci_secrets");
const countVariables = (sql: SqlStorage): number =>
  countOf(sql, "ci_variables");

function putSecret(
  sql: SqlStorage,
  name: string,
  sealed: string,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_secrets (name, value, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    name,
    sealed,
    now,
    now,
  );
}

function deleteSecret(sql: SqlStorage, name: string): boolean {
  return (
    sql.exec("DELETE FROM ci_secrets WHERE name = ?", name).rowsWritten > 0
  );
}

function selectVariable(
  sql: SqlStorage,
  name: string,
): Ci.VariableVal | undefined {
  const [row] = sql
    .exec<Row>("SELECT * FROM ci_variables WHERE name = ?", name)
    .toArray();
  return row === undefined ? undefined : variableOf(row);
}

function selectVariables(
  sql: SqlStorage,
  limit: number,
  offset: number,
): Ci.VariableVal[] {
  return sql
    .exec<Row>(
      "SELECT * FROM ci_variables ORDER BY name LIMIT ? OFFSET ?",
      limit,
      offset,
    )
    .toArray()
    .map(variableOf);
}

/** The bytes of every variable's value but `name`'s. */
function variableBytesBesides(sql: SqlStorage, name: string): number {
  return (
    sql
      .exec<{ n: number | null }>(
        "SELECT SUM(LENGTH(CAST(value AS BLOB))) AS n FROM ci_variables WHERE name != ?",
        name,
      )
      .one().n ?? 0
  );
}

function insertVariable(
  sql: SqlStorage,
  name: string,
  value: string,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ci_variables (name, value, created_at, updated_at) VALUES (?, ?, ?, ?)",
    name,
    value,
    now,
    now,
  );
}

function updateVariable(
  sql: SqlStorage,
  name: string,
  to: string,
  value: string,
  now: number,
): void {
  sql.exec(
    "UPDATE ci_variables SET name = ?, value = ?, updated_at = ? WHERE name = ?",
    to,
    value,
    now,
    name,
  );
}

function deleteVariable(sql: SqlStorage, name: string): boolean {
  return (
    sql.exec("DELETE FROM ci_variables WHERE name = ?", name).rowsWritten > 0
  );
}

export {
  countSecrets,
  countVariables,
  deleteSecret,
  deleteVariable,
  insertVariable,
  putKey,
  putSecret,
  selectKey,
  selectSealed,
  selectSecret,
  selectSecrets,
  selectVariable,
  selectVariables,
  updateVariable,
  variableBytesBesides,
};
