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
import migration0009 from "../../migrations/credential/0009-browser.sql";
import migration0010 from "../../migrations/credential/0010-browser-token.sql";
import program0001 from "../../migrations/token-program/0001-token-program.sql";
import { newTokenAppId } from "@githost/lib/claims";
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
  { aspect: "credential", version: 9, name: "browser", sql: migration0009 },
  {
    aspect: "credential",
    version: 10,
    name: "browser-token",
    sql: migration0010,
  },
  // Columns of Token: an aspect of its own, after the table it adds to.
  {
    aspect: "token-program",
    version: 1,
    name: "token-program",
    sql: program0001,
  },
];

const TOKEN_COLUMNS =
  "accountId, tokenId, kind, name, hash, full, permissions, repositories, refs, paths, " +
  "expiresAt, lastUsedAt, revokedAt, createdAt, openedBy, agentsOrg, madeBy, madeWith, ownHands, appId";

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

/** A personal token by its app id (TokenApp), live or not; undefined when none has it. */
function selectTokenByAppId(
  sql: SqlStorage,
  appId: number,
): Credential.Val | undefined {
  const row = sql
    .exec<Credential.Row>(
      "SELECT " + TOKEN_COLUMNS + " FROM Token WHERE appId = ? AND kind = 'p'",
      appId,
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
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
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
      params.ownHands ? 1 : 0,
      params.appId === undefined && params.kind === "p"
        ? newTokenAppId()
        : (params.appId ?? null),
    )
    .one();
  return Credential.fromRow(row);
}

/** Record a use of the web session `ref` at `now`, and move its end to `expiresAt`. */
function slideSession(
  sql: SqlStorage,
  ref: Credential.Ref,
  now: number,
  expiresAt: number,
): void {
  sql.exec(
    "UPDATE Token SET lastUsedAt = ?, expiresAt = ? WHERE accountId = ? AND tokenId = ? AND kind = 's'",
    now,
    expiresAt,
    ref.accountId,
    ref.tokenId,
  );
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

const BROWSER_COLUMNS =
  "accountId, hash, session, next, createdAt, expiresAt, token, grantVersion";

/** Expired browser codes or sessions one insert deletes, at most. */
const PRUNE_BROWSER = 20;

/** The browser tables: a sign-in code's, or a browser session's. */
type BrowserTable = "BrowserCode" | "BrowserSession";

/** Keep a browser code's or session's hash; a few expired ones go first. */
function insertBrowser(
  sql: SqlStorage,
  table: BrowserTable,
  row: Credential.BrowserVal,
): void {
  sql
    .exec(
      "DELETE FROM " +
        table +
        " WHERE accountId = ? AND hash IN (SELECT hash FROM " +
        table +
        " WHERE accountId = ? AND expiresAt <= ? LIMIT ?)",
      row.accountId,
      row.accountId,
      row.createdAt,
      PRUNE_BROWSER,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO " +
        table +
        " (" +
        BROWSER_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      row.accountId,
      row.hash,
      row.session,
      row.next,
      row.createdAt,
      row.expiresAt,
      row.token,
      row.grantVersion,
    )
    .toArray();
}

/** A browser session by its hash, expired or not; undefined when none has it. */
function selectBrowserSession(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): Credential.BrowserVal | undefined {
  return sql
    .exec<Credential.BrowserVal>(
      "SELECT " +
        BROWSER_COLUMNS +
        " FROM BrowserSession WHERE accountId = ? AND hash = ?",
      accountId,
      hash,
    )
    .toArray()[0];
}

/**
 * Take a sign-in code by its hash: deleted as it's read, in the one statement, so it's used once
 * however many ask at once. Expired or not; undefined when none has it (used, or never made).
 */
function takeBrowserCode(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): Credential.BrowserVal | undefined {
  return sql
    .exec<Credential.BrowserVal>(
      "DELETE FROM BrowserCode WHERE accountId = ? AND hash = ? RETURNING " +
        BROWSER_COLUMNS,
      accountId,
      hash,
    )
    .toArray()[0];
}

/** End a session's browser sessions and codes at once (its stop, a sign-out). How many went. */
function deleteBrowserOf(
  sql: SqlStorage,
  accountId: number,
  session: string,
): number {
  let n = 0;
  for (const table of ["BrowserCode", "BrowserSession"] as const)
    n += sql
      .exec(
        "DELETE FROM " +
          table +
          " WHERE accountId = ? AND session = ? RETURNING hash",
        accountId,
        session,
      )
      .toArray().length;
  return n;
}

/** One browser session by its hash, ended now (a sign-out from the browser). */
function deleteBrowserSession(
  sql: SqlStorage,
  accountId: number,
  hash: string,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM BrowserSession WHERE accountId = ? AND hash = ? RETURNING hash",
        accountId,
        hash,
      )
      .toArray().length > 0
  );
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
  selectTokenByAppId as selectByAppId,
  selectToken as select,
  insertToken as insert,
  revokeTokensMadeBy,
  touchToken as touch,
  slideSession as slide,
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
  insertBrowser,
  selectBrowserSession,
  takeBrowserCode,
  deleteBrowserOf,
  deleteBrowserSession,
  MAX_LIVE_TOKENS,
  ENDED_TOKEN_KEEP_MS,
  RETENTION_PAGE,
};
