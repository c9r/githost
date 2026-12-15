// The connector aspect's DO SQL (migrations/connector/0001-initial.sql), at a person's own object:
// the grants, codes and tokens githost issues as mcp's OAuth authorization server. Plain synchronous
// statements; connector-ops.ts runs each exchange in one transaction, so two refreshes of one token
// can't both see it unused.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/connector/0001-initial.sql";

/** The connector aspect's migrations, spread into the Domain's list. Append only. */
const connectorMigrations: readonly Migration[] = [
  { aspect: "connector", version: 1, name: "initial", sql: migration0001 },
];

type GrantRow = {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  scope: string;
  createdAt: number;
  endsAt: number;
  lastUsedAt: number;
  revokedAt: number | null;
};

type CodeRow = {
  hash: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  scope: string;
  challenge: string;
  expiresAt: number;
  grantId: string | null;
};

type TokenRow = {
  hash: string;
  grantId: string;
  kind: string;
  pair: string;
  expiresAt: number | null;
  rotatedAt: number | null;
  successor: string | null;
  graceUsed: number;
  revokedAt: number | null;
  createdAt: number;
};

const GRANT_COLUMNS =
  "id, clientId, clientName, redirectUri, resource, scope, createdAt, endsAt, lastUsedAt, revokedAt";
const CODE_COLUMNS =
  "hash, clientId, clientName, redirectUri, resource, scope, challenge, expiresAt, grantId";
const TOKEN_COLUMNS =
  "hash, grantId, kind, pair, expiresAt, rotatedAt, successor, graceUsed, revokedAt, createdAt";

/** A grant that stands, as SQL, for the binds `now, idleSince`. */
const STANDS = "revokedAt IS NULL AND endsAt > ? AND lastUsedAt > ?";

function selectGrant(sql: SqlStorage, id: string): GrantRow | undefined {
  return sql
    .exec<GrantRow>(
      "SELECT " + GRANT_COLUMNS + " FROM ConnectorGrant WHERE id = ?",
      id,
    )
    .toArray()[0];
}

/** The grants that stand, newest first, at most `limit`. */
function selectStanding(
  sql: SqlStorage,
  now: number,
  idleSince: number,
  limit: number,
): GrantRow[] {
  return sql
    .exec<GrantRow>(
      "SELECT " +
        GRANT_COLUMNS +
        " FROM ConnectorGrant WHERE " +
        STANDS +
        " ORDER BY createdAt DESC LIMIT ?",
      now,
      idleSince,
      limit,
    )
    .toArray();
}

function countStanding(
  sql: SqlStorage,
  now: number,
  idleSince: number,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM ConnectorGrant WHERE " + STANDS,
      now,
      idleSince,
    )
    .one().n;
}

function insertGrant(sql: SqlStorage, grant: GrantRow): GrantRow {
  return sql
    .exec<GrantRow>(
      "INSERT INTO ConnectorGrant (" +
        GRANT_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        GRANT_COLUMNS,
      grant.id,
      grant.clientId,
      grant.clientName,
      grant.redirectUri,
      grant.resource,
      grant.scope,
      grant.createdAt,
      grant.endsAt,
      grant.lastUsedAt,
      grant.revokedAt,
    )
    .one();
}

function touchGrant(sql: SqlStorage, id: string, now: number): void {
  sql
    .exec(
      "UPDATE ConnectorGrant SET lastUsedAt = ? WHERE id = ? RETURNING id",
      now,
      id,
    )
    .toArray();
}

/** End a grant and every token it issued; false when it had ended already (or isn't). */
function revokeGrant(sql: SqlStorage, id: string, now: number): boolean {
  const ended = sql
    .exec(
      "UPDATE ConnectorGrant SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL RETURNING id",
      now,
      id,
    )
    .toArray();
  sql
    .exec(
      "UPDATE ConnectorToken SET revokedAt = ? WHERE grantId = ? AND revokedAt IS NULL RETURNING hash",
      now,
      id,
    )
    .toArray();
  return ended.length > 0;
}

/** End every grant and token (the account revoked or retired). */
function revokeAll(sql: SqlStorage, now: number): void {
  sql
    .exec(
      "UPDATE ConnectorGrant SET revokedAt = ? WHERE revokedAt IS NULL RETURNING id",
      now,
    )
    .toArray();
  sql
    .exec(
      "UPDATE ConnectorToken SET revokedAt = ? WHERE revokedAt IS NULL RETURNING hash",
      now,
    )
    .toArray();
}

/** Keep a new code; unused codes that expired before `stale` go first. */
function insertCode(sql: SqlStorage, code: CodeRow, stale: number): void {
  sql
    .exec(
      "DELETE FROM ConnectorCode WHERE expiresAt < ? AND grantId IS NULL RETURNING hash",
      stale,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO ConnectorCode (" +
        CODE_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING hash",
      code.hash,
      code.clientId,
      code.clientName,
      code.redirectUri,
      code.resource,
      code.scope,
      code.challenge,
      code.expiresAt,
      code.grantId,
    )
    .toArray();
}

function selectCode(sql: SqlStorage, hash: string): CodeRow | undefined {
  return sql
    .exec<CodeRow>(
      "SELECT " + CODE_COLUMNS + " FROM ConnectorCode WHERE hash = ?",
      hash,
    )
    .toArray()[0];
}

function useCode(sql: SqlStorage, hash: string, grantId: string): void {
  sql
    .exec(
      "UPDATE ConnectorCode SET grantId = ? WHERE hash = ? RETURNING hash",
      grantId,
      hash,
    )
    .toArray();
}

function insertToken(sql: SqlStorage, token: TokenRow): void {
  sql
    .exec(
      "INSERT INTO ConnectorToken (" +
        TOKEN_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING hash",
      token.hash,
      token.grantId,
      token.kind,
      token.pair,
      token.expiresAt,
      token.rotatedAt,
      token.successor,
      token.graceUsed,
      token.revokedAt,
      token.createdAt,
    )
    .toArray();
}

function selectToken(
  sql: SqlStorage,
  hash: string,
  kind: "access" | "refresh",
): TokenRow | undefined {
  return sql
    .exec<TokenRow>(
      "SELECT " +
        TOKEN_COLUMNS +
        " FROM ConnectorToken WHERE hash = ? AND kind = ?",
      hash,
      kind,
    )
    .toArray()[0];
}

/** Has the pair's refresh token been used? */
function pairRotated(sql: SqlStorage, pair: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ConnectorToken WHERE pair = ? AND kind = 'refresh' AND rotatedAt IS NOT NULL",
        pair,
      )
      .toArray().length > 0
  );
}

function revokePair(sql: SqlStorage, pair: string, now: number): void {
  sql
    .exec(
      "UPDATE ConnectorToken SET revokedAt = ? WHERE pair = ? AND revokedAt IS NULL RETURNING hash",
      now,
      pair,
    )
    .toArray();
}

/** A refresh token used: when first, the pair it made, and whether this was the grace retry. */
function rotate(
  sql: SqlStorage,
  hash: string,
  successor: string,
  graceUsed: boolean,
  now: number,
): void {
  sql
    .exec(
      "UPDATE ConnectorToken SET rotatedAt = coalesce(rotatedAt, ?), successor = ?, graceUsed = ? " +
        "WHERE hash = ? RETURNING hash",
      now,
      successor,
      graceUsed ? 1 : 0,
      hash,
    )
    .toArray();
}

export type { CodeRow, GrantRow, TokenRow };
export {
  connectorMigrations as migrations,
  countStanding,
  insertCode,
  insertGrant,
  insertToken,
  pairRotated,
  revokeAll,
  revokeGrant,
  revokePair,
  rotate,
  selectCode,
  selectGrant,
  selectStanding,
  selectToken,
  touchGrant,
  useCode,
};
