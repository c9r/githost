// The credential aspect's DO SQL: the Token table (personal access tokens and web sessions). Every
// statement is indexed (the primary key, the hash, or TokenEnded) and touches a bounded number of
// rows: at most MAX_LIVE_TOKENS live tokens, plus ended ones kept 90 days.

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/credential/0001-initial.sql";
import migration0002 from "../../migrations/credential/0002-session-tokens.sql";
import migration0003 from "../../migrations/credential/0003-made-by.sql";
import migration0004 from "../../migrations/credential/0004-agents-org.sql";
import migration0005 from "../../migrations/credential/0005-token-runner.sql";
import migration0006 from "../../migrations/credential/0006-ending.sql";
import migration0007 from "../../migrations/credential/0007-made-with.sql";
import migration0008 from "../../migrations/credential/0008-audit.sql";
import type { Migration } from "@githost/lib/migrate";
import * as Caps from "../caps/caps.ts";
import * as Credential from "./credential.ts";

/** The credential aspect's migrations, spread into the Domain's list. Append only. */
const credentialMigrations: readonly Migration[] = [
  { aspect: "credential", version: 1, name: "initial", sql: migration0001 },
  {
    aspect: "credential",
    version: 2,
    name: "session-tokens",
    sql: migration0002,
  },
  { aspect: "credential", version: 3, name: "made-by", sql: migration0003 },
  { aspect: "credential", version: 4, name: "agents-org", sql: migration0004 },
  {
    aspect: "credential",
    version: 5,
    name: "token-runner",
    sql: migration0005,
  },
  { aspect: "credential", version: 6, name: "ending", sql: migration0006 },
  {
    aspect: "credential",
    version: 7,
    name: "made-with",
    sql: migration0007,
  },
  // After the audit log's own tables (the Domain's list has them first).
  { aspect: "credential", version: 8, name: "audit", sql: migration0008 },
];

const TOKEN_COLUMNS =
  "accountId, tokenId, kind, name, hash, full, permissions, repositories, refs, paths, " +
  "expiresAt, lastUsedAt, revokedAt, createdAt, openedBy, agentsOrg, madeBy, madeWith";

/** When a token ended: the earlier of its revocation and its expiry (TokenEnded's expression). */
const ENDED =
  "min(coalesce(revokedAt, expiresAt), coalesce(expiresAt, revokedAt))";

/**
 * Most personal access tokens any account can hold live, at the highest an administrator raises its
 * cap to (its own is CapsOps.capOf "tokens"); the list shows this many and says if ended ones were cut.
 */
const MAX_LIVE_TOKENS = Caps.CEILINGS.tokens;
/** Ended personal tokens are kept this long (docs/RETENTION.md). */
const ENDED_TOKEN_KEEP_MS = 90 * 86_400_000;
/** Most ended tokens one retention page deletes. */
const RETENTION_PAGE = 2_000;

/** A token by its hash, live or not; undefined when no Token row has it. */
function selectTokenByHash(
  sql: SqlStorage,
  hash: string,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "SELECT " + TOKEN_COLUMNS + " FROM Token WHERE hash = ?",
      hash,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

function selectToken(
  sql: SqlStorage,
  ref: Credential.Ref,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "SELECT " +
        TOKEN_COLUMNS +
        " FROM Token WHERE accountId = ? AND tokenId = ?",
      ref.accountId,
      ref.tokenId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/** A new token. */
function insertToken(
  sql: SqlStorage,
  params: Credential.Def & Partial<Credential.Val>,
): Credential.Val {
  const row = sql
    .exec<Credential.Row>(
      "INSERT INTO Token (" +
        TOKEN_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        TOKEN_COLUMNS,
      params.accountId,
      params.tokenId,
      params.kind,
      params.name,
      params.hash,
      params.full ? 1 : 0,
      JSON.stringify(params.permissions),
      JSON.stringify(params.repositories),
      params.refs === null ? null : JSON.stringify(params.refs),
      params.paths === null ? null : JSON.stringify(params.paths),
      params.expiresAt,
      params.lastUsedAt ?? null,
      params.revokedAt ?? null,
      params.createdAt ?? Date.now(),
      params.openedBy,
      params.agentsOrg,
      params.madeBy,
      params.madeWith,
    )
    .one();
  return Credential.fromRow(row);
}

/** Record a use of `ref` at `now`. */
function touchToken(
  sql: SqlStorage,
  ref: Credential.Ref,
  now: number,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "UPDATE Token SET lastUsedAt = ? WHERE accountId = ? AND tokenId = ? RETURNING " +
        TOKEN_COLUMNS,
      now,
      ref.accountId,
      ref.tokenId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/** The account's live personal tokens at `now`. */
function countLiveTokens(
  sql: SqlStorage,
  accountId: number,
  now: number,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM Token WHERE accountId = ? AND kind = 'p' AND (" +
        ENDED +
        " IS NULL OR " +
        ENDED +
        " > ?)",
      accountId,
      now,
    )
    .one().n;
}

/** A page of the account's personal tokens. */
interface TokenPage {
  readonly tokens: readonly Credential.Val[];
  /** Ended tokens past the page were cut. */
  readonly more: boolean;
}

/** Personal tokens, live ones first, then ended ones, newest first within each. */
function listTokens(
  sql: SqlStorage,
  accountId: number,
  now: number,
): TokenPage {
  const rows = sql
    .exec<Credential.Row>(
      "SELECT " +
        TOKEN_COLUMNS +
        " FROM Token WHERE accountId = ? AND kind = 'p' ORDER BY coalesce(" +
        ENDED +
        " <= ?, 0), createdAt DESC, tokenId DESC LIMIT ?",
      accountId,
      now,
      MAX_LIVE_TOKENS + 1,
    )
    .toArray();
  return {
    tokens: rows.slice(0, MAX_LIVE_TOKENS).map(Credential.fromRow),
    more: rows.length > MAX_LIVE_TOKENS,
  };
}

/** Revoke one live personal token; undefined when there's no such live token. */
function revokeToken(
  sql: SqlStorage,
  ref: Credential.Ref,
  now: number,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "UPDATE Token SET revokedAt = ? WHERE accountId = ? AND tokenId = ? AND kind = 'p' AND revokedAt IS NULL RETURNING " +
        TOKEN_COLUMNS,
      now,
      ref.accountId,
      ref.tokenId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/** End every credential of the account: personal tokens revoked, sessions deleted. Returns the ids ended. */
/** Revoke the live personal tokens `madeBy` made for the account; their ids (TokenMadeBy). */
function revokeTokensMadeBy(
  sql: SqlStorage,
  accountId: number,
  madeBy: number,
  now: number,
): readonly string[] {
  return sql
    .exec<{ tokenId: string }>(
      "UPDATE Token SET revokedAt = ? WHERE accountId = ? AND madeBy = ? AND kind = 'p' " +
        "AND revokedAt IS NULL RETURNING tokenId",
      now,
      accountId,
      madeBy,
    )
    .toArray()
    .map((r) => r.tokenId);
}

function revokeAllTokens(
  sql: SqlStorage,
  accountId: number,
  now: number,
): readonly string[] {
  const revoked = sql
    .exec<{ tokenId: string }>(
      "UPDATE Token SET revokedAt = ? WHERE accountId = ? AND kind = 'p' AND revokedAt IS NULL RETURNING tokenId",
      now,
      accountId,
    )
    .toArray();
  const ended = sql
    .exec<{ tokenId: string }>(
      "DELETE FROM Token WHERE accountId = ? AND kind = 's' RETURNING tokenId",
      accountId,
    )
    .toArray();
  return [...revoked, ...ended].map((r) => r.tokenId);
}

/** Record that the token made `agentId`, or issued it a token; the first time stands. */
function insertTokenAgent(
  sql: SqlStorage,
  tokenId: string,
  agentId: number,
  at: number,
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO TokenAgent (tokenId, agentId, at) VALUES (?, ?, ?) ON CONFLICT (tokenId, agentId) DO NOTHING RETURNING agentId",
        tokenId,
        agentId,
        at,
      )
      .toArray().length > 0
  );
}

/** The agents the token made, issued a token for or changed the grant of, with ids past `after`, by id. */
function pageTokenAgents(
  sql: SqlStorage,
  tokenId: string,
  after: number,
  limit: number,
): readonly Credential.TokenAgent[] {
  return sql
    .exec<Credential.TokenAgent>(
      "SELECT agentId, at FROM TokenAgent WHERE tokenId = ? AND agentId > ? ORDER BY agentId LIMIT ?",
      tokenId,
      after,
      limit,
    )
    .toArray();
}

/** Record a runner the token registers; a repeat changes nothing. */
function insertTokenRunner(
  sql: SqlStorage,
  tokenId: string,
  { ownerId, runnerId, name }: Credential.TokenRunnerBody,
  at: number,
): void {
  sql.exec(
    "INSERT INTO TokenRunner (tokenId, ownerId, runnerId, name, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tokenId, runnerId) DO NOTHING",
    tokenId,
    ownerId,
    runnerId,
    name,
    at,
  );
}

/** The runners the token registered, with ids past `after`, by id. */
function pageTokenRunners(
  sql: SqlStorage,
  tokenId: string,
  after: string,
  limit: number,
): readonly Credential.TokenRunner[] {
  return sql
    .exec<Credential.TokenRunner>(
      "SELECT ownerId, runnerId, name, at FROM TokenRunner WHERE tokenId = ? AND runnerId > ? ORDER BY runnerId LIMIT ?",
      tokenId,
      after,
      limit,
    )
    .toArray();
}

/** Delete the web session with this hash, if there is one. */
function deleteTokenSession(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "DELETE FROM Token WHERE accountId = ? AND kind = 's' AND hash = ? RETURNING " +
        TOKEN_COLUMNS,
      accountId,
      hash,
    )
    .toArray()[0];
  return row === undefined ? undefined : Credential.fromRow(row);
}

/** Delete the web sessions a personal token's sign-in opened (its rotation or revocation ends them). */
function deleteSessionsOpenedBy(sql: SqlStorage, ref: Credential.Ref): number {
  return sql
    .exec<{ tokenId: string }>(
      "DELETE FROM Token WHERE accountId = ? AND kind = 's' AND openedBy = ? RETURNING tokenId",
      ref.accountId,
      ref.tokenId,
    )
    .toArray().length;
}

/** Delete the account's web sessions that expired before `now` (as new ones are made). */
function deleteExpiredTokenSessions(
  sql: SqlStorage,
  accountId: number,
  now: number,
): number {
  return sql
    .exec<{ tokenId: string }>(
      "DELETE FROM Token WHERE accountId = ? AND kind = 's' AND expiresAt < ? RETURNING tokenId",
      accountId,
      now,
    )
    .toArray().length;
}

/**
 * One page of personal tokens that ended more than ENDED_TOKEN_KEEP_MS before `now`, oldest first.
 * Returns how many were deleted; fewer than a page means none are left.
 */
function pruneEndedTokens(sql: SqlStorage, now: number): number {
  return sql
    .exec<{ tokenId: string }>(
      "DELETE FROM Token WHERE rowid IN (SELECT rowid FROM Token WHERE kind = 'p' AND " +
        ENDED +
        " <= ? ORDER BY " +
        ENDED +
        " LIMIT ?) RETURNING tokenId",
      now - ENDED_TOKEN_KEEP_MS,
      RETENTION_PAGE,
    )
    .toArray().length;
}

/** The retention pass's wake mark. */
type CredentialRetentionVal = {
  readonly accountId: number;
  readonly dueAt: number;
  readonly generation: number;
};

const RETENTION_COLUMNS = "accountId, dueAt, generation";

function selectRetention(
  sql: SqlStorage,
  accountId: number,
): CredentialRetentionVal | undefined {
  return sql
    .exec<CredentialRetentionVal>(
      "SELECT " +
        RETENTION_COLUMNS +
        " FROM CredentialRetention WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

function upsertRetention(
  sql: SqlStorage,
  mark: CredentialRetentionVal,
): CredentialRetentionVal {
  return sql
    .exec<CredentialRetentionVal>(
      "INSERT INTO CredentialRetention (" +
        RETENTION_COLUMNS +
        ") VALUES (?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
        "dueAt = excluded.dueAt, generation = excluded.generation RETURNING " +
        RETENTION_COLUMNS,
      mark.accountId,
      mark.dueAt,
      mark.generation,
    )
    .one();
}

function deleteRetention(
  sql: SqlStorage,
  accountId: number,
): CredentialRetentionVal | undefined {
  return sql
    .exec<CredentialRetentionVal>(
      "DELETE FROM CredentialRetention WHERE accountId = ? RETURNING " +
        RETENTION_COLUMNS,
      accountId,
    )
    .toArray()[0];
}

/** When the oldest ended personal token of the account is due to go; null when none has ended. */
function selectNextEndedDue(sql: SqlStorage, accountId: number): number | null {
  const row = sql
    .exec<{ ended: number | null }>(
      "SELECT min(" +
        ENDED +
        ") AS ended FROM Token WHERE accountId = ? AND kind = 'p'",
      accountId,
    )
    .one();
  return row.ended === null ? null : row.ended + ENDED_TOKEN_KEEP_MS;
}

const SESSION_TOKEN_COLUMNS = "accountId, hash, session, createdAt, expiresAt";

/** Expired session tokens one mint deletes, at most. */
const PRUNE_SESSION_TOKENS = 20;

/** Keep a session token's hash; a few expired ones go first. */
function insertSessionToken(
  sql: SqlStorage,
  token: Credential.SessionTokenVal,
): Credential.SessionTokenVal {
  sql
    .exec(
      "DELETE FROM SessionToken WHERE accountId = ? AND hash IN (SELECT hash FROM SessionToken " +
        "WHERE accountId = ? AND expiresAt <= ? LIMIT ?) RETURNING hash",
      token.accountId,
      token.accountId,
      token.createdAt,
      PRUNE_SESSION_TOKENS,
    )
    .toArray();
  return sql
    .exec<Credential.SessionTokenVal>(
      "INSERT INTO SessionToken (" +
        SESSION_TOKEN_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?) RETURNING " +
        SESSION_TOKEN_COLUMNS,
      token.accountId,
      token.hash,
      token.session,
      token.createdAt,
      token.expiresAt,
    )
    .one();
}

/** A session token by its hash, expired or not; undefined when none has it. */
function selectSessionToken(
  sql: SqlStorage,
  hash: string,
): Credential.SessionTokenVal | undefined {
  return sql
    .exec<Credential.SessionTokenVal>(
      "SELECT " + SESSION_TOKEN_COLUMNS + " FROM SessionToken WHERE hash = ?",
      hash,
    )
    .toArray()[0];
}

/** Delete the agent session token with this hash (it was found leaked); whether there was one. */
function deleteSessionTokenByHash(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM SessionToken WHERE accountId = ? AND hash = ? RETURNING hash",
        accountId,
        hash,
      )
      .toArray().length > 0
  );
}

export type { TokenPage as Page, CredentialRetentionVal as RetentionVal };
export {
  credentialMigrations as migrations,
  selectTokenByHash as selectByHash,
  selectToken as select,
  insertToken as insert,
  revokeTokensMadeBy,
  touchToken as touch,
  countLiveTokens as countLive,
  listTokens as list,
  revokeToken as revoke,
  revokeAllTokens as revokeAll,
  insertTokenAgent,
  pageTokenAgents,
  insertTokenRunner,
  pageTokenRunners,
  deleteTokenSession as deleteSession,
  deleteSessionTokenByHash,
  deleteSessionsOpenedBy,
  deleteExpiredTokenSessions as deleteExpiredSessions,
  pruneEndedTokens as pruneEnded,
  selectRetention,
  upsertRetention,
  deleteRetention,
  selectNextEndedDue as nextEndedDue,
  insertSessionToken,
  selectSessionToken,
  MAX_LIVE_TOKENS,
  ENDED_TOKEN_KEEP_MS,
  RETENTION_PAGE,
};
