// The warning before agents' tokens run out: its DO SQL (migrations/credential/0006-ending.sql).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Credential from "./credential.ts";

/** The next time an agent looks at its tokens' end, and the generation of the message that wakes it. */
type EndingWake = {
  readonly accountId: number;
  readonly dueAt: number;
  readonly generation: number;
  /** The end its person's list has for it; null: it isn't in the list. */
  readonly toldEnd: number | null;
};

const WAKE_COLUMNS = "accountId, dueAt, generation, toldEnd";

function selectWake(
  sql: SqlStorage,
  accountId: number,
): EndingWake | undefined {
  return sql
    .exec<EndingWake>(
      "SELECT " + WAKE_COLUMNS + " FROM TokenEndingWake WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

function upsertWake(sql: SqlStorage, wake: EndingWake): void {
  sql.exec(
    "INSERT INTO TokenEndingWake (" +
      WAKE_COLUMNS +
      ") VALUES (?, ?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
      "dueAt = excluded.dueAt, generation = excluded.generation, toldEnd = excluded.toldEnd",
    wake.accountId,
    wake.dueAt,
    wake.generation,
    wake.toldEnd,
  );
}

/**
 * When the account's personal tokens end, the last of them, run out or not; null when one never does,
 * or all are revoked. At most MAX_LIVE_TOKENS live rows, and the ended ones kept 90 days.
 */
function selectLastEnd(sql: SqlStorage, accountId: number): number | null {
  const row = sql
    .exec<{ lastEnd: number | null; endless: number | null }>(
      "SELECT max(expiresAt) AS lastEnd, sum(expiresAt IS NULL) AS endless FROM Token " +
        "WHERE accountId = ? AND kind = 'p' AND revokedAt IS NULL",
      accountId,
    )
    .one();
  return (row.endless ?? 0) > 0 ? null : row.lastEnd;
}

/** When any of the account's live personal tokens was last used; null: none ever was. */
function selectLastUsed(
  sql: SqlStorage,
  accountId: number,
  now: number,
): number | null {
  return sql
    .exec<{ usedAt: number | null }>(
      "SELECT max(lastUsedAt) AS usedAt FROM Token " +
        "WHERE accountId = ? AND kind = 'p' AND revokedAt IS NULL AND (expiresAt IS NULL OR expiresAt > ?)",
      accountId,
      now,
    )
    .one().usedAt;
}

/**
 * Move to `end` the end of the personal tokens that end last, run out or not, and answer how many: an
 * earlier end among the rest was chosen for its token, and stays. Never a revoked or a replaced one
 * (both are revoked), and none while one never ends or ends later than `end`.
 */
function moveLastEnd(sql: SqlStorage, accountId: number, end: number): number {
  return sql
    .exec<{ tokenId: string }>(
      "UPDATE Token SET expiresAt = ? WHERE accountId = ? AND kind = 'p' AND revokedAt IS NULL " +
        "AND expiresAt < ? AND expiresAt = (SELECT max(expiresAt) FROM Token WHERE accountId = ? " +
        "AND kind = 'p' AND revokedAt IS NULL) AND NOT EXISTS (SELECT 1 FROM Token WHERE accountId = ? " +
        "AND kind = 'p' AND revokedAt IS NULL AND expiresAt IS NULL) RETURNING tokenId",
      end,
      accountId,
      end,
      accountId,
      accountId,
    )
    .toArray().length;
}

/** Record what an agent says of its tokens' end; false when it said the same before. */
function upsertEnding(sql: SqlStorage, body: Credential.EndingBody): boolean {
  return (
    sql
      .exec(
        "INSERT INTO EndingAgent (agentId, login, chain, endsAt, warning, madeAt, usedAt, told) VALUES (?, ?, ?, ?, ?, ?, ?, 0) " +
          "ON CONFLICT (agentId) DO UPDATE SET login = excluded.login, chain = excluded.chain, endsAt = excluded.endsAt, " +
          "warning = excluded.warning, usedAt = excluded.usedAt, told = 0, refused = NULL " +
          "WHERE endsAt <> excluded.endsAt OR warning <> excluded.warning RETURNING agentId",
        body.agentId,
        body.login,
        JSON.stringify(body.chain),
        body.endsAt,
        body.warning,
        body.madeAt,
        body.usedAt,
      )
      .toArray().length > 0
  );
}

/** Forget an agent: its tokens end at another time now, or never. */
function deleteEnding(sql: SqlStorage, agentId: number): void {
  sql.exec("DELETE FROM EndingAgent WHERE agentId = ?", agentId);
}

type EndingAgentRow = {
  readonly agentId: number;
  readonly login: string;
  readonly endsAt: number;
  readonly madeAt: number;
  readonly usedAt: number | null;
  readonly until: number | null;
  readonly refused: string | null;
  readonly madeWith: "revoked" | "gone" | null;
};

/**
 * Whether a token of this account's that made the agent, or one above it, or gave one a token, was
 * revoked since, or is gone (an ended token's row is kept 90 days). What a stolen token made reads so.
 */
const MADE_WITH =
  "(SELECT CASE WHEN sum(t.revokedAt IS NOT NULL) > 0 THEN 'revoked' " +
  "WHEN sum(t.tokenId IS NULL) > 0 THEN 'gone' END FROM TokenAgent AS a " +
  "LEFT JOIN Token AS t ON t.tokenId = a.tokenId " +
  "WHERE a.agentId = e.agentId OR a.agentId IN (SELECT value FROM json_each(e.chain)))";

/** The agents whose tokens end or have ended, soonest first, the never used first in each group. */
function selectEnding(
  sql: SqlStorage,
  limit: number,
): readonly Credential.EndingListed[] {
  return sql
    .exec<EndingAgentRow>(
      "SELECT agentId, login, endsAt, madeAt, usedAt, until, refused, " +
        MADE_WITH +
        " AS madeWith FROM EndingAgent AS e ORDER BY endsAt, madeWith IS NULL, usedAt IS NOT NULL, login LIMIT ?",
      limit,
    )
    .toArray();
}

/** Mark an agent of the list to be carried on until `until`; false when it isn't there. */
function markCarried(sql: SqlStorage, agentId: number, until: number): boolean {
  return (
    sql
      .exec(
        "UPDATE EndingAgent SET until = ?, refused = NULL WHERE agentId = ? RETURNING agentId",
        until,
        agentId,
      )
      .toArray().length > 0
  );
}

/** The next agents to carry on, with ids past `after`, by id. */
function selectCarried(
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly { readonly agentId: number; readonly until: number }[] {
  return sql
    .exec<{ agentId: number; until: number }>(
      "SELECT agentId, until FROM EndingAgent WHERE until IS NOT NULL AND agentId > ? ORDER BY agentId LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/** Its Account said it can't be carried on, and why. */
function markRefused(sql: SqlStorage, agentId: number, why: string): void {
  sql.exec(
    "UPDATE EndingAgent SET until = NULL, refused = ? WHERE agentId = ?",
    why,
    agentId,
  );
}

/** The agents of one warning that no notice has counted: how many, and one's login. */
function countUntold(
  sql: SqlStorage,
  endsAt: number,
  warning: Credential.EndingWarning,
): { readonly n: number; readonly login: string | null } {
  return sql
    .exec<{ n: number; login: string | null }>(
      "SELECT count(*) AS n, min(login) AS login FROM EndingAgent WHERE endsAt = ? AND warning = ? AND told = 0",
      endsAt,
      warning,
    )
    .one();
}

function markTold(
  sql: SqlStorage,
  endsAt: number,
  warning: Credential.EndingWarning,
): void {
  sql.exec(
    "UPDATE EndingAgent SET told = 1 WHERE endsAt = ? AND warning = ? AND told = 0",
    endsAt,
    warning,
  );
}

/** Forget the agents whose tokens ended before `before`. */
function pruneEnding(sql: SqlStorage, before: number): void {
  sql.exec("DELETE FROM EndingAgent WHERE endsAt < ?", before);
}

export {
  countUntold,
  deleteEnding,
  markCarried,
  markRefused,
  markTold,
  moveLastEnd,
  pruneEnding,
  selectCarried,
  selectEnding,
  selectLastEnd,
  selectLastUsed,
  selectWake,
  upsertEnding,
  upsertWake,
};
