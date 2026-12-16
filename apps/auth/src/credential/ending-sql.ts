// The warning before agents' tokens run out: its DO SQL (migrations/credential/0006-ending.sql).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Credential from "./credential.ts";

/** The next time an agent looks at its tokens' end, and the generation of the message that wakes it. */
type EndingWake = {
  readonly accountId: number;
  readonly dueAt: number;
  readonly generation: number;
};

const WAKE_COLUMNS = "accountId, dueAt, generation";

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
      ") VALUES (?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET " +
      "dueAt = excluded.dueAt, generation = excluded.generation",
    wake.accountId,
    wake.dueAt,
    wake.generation,
  );
}

/**
 * When the last of the account's live personal tokens ends; null when one never does, or none is live.
 * At most MAX_LIVE_TOKENS live rows, and the ended ones kept 90 days.
 */
function selectLastEnd(
  sql: SqlStorage,
  accountId: number,
  now: number,
): number | null {
  const row = sql
    .exec<{ lastEnd: number | null; endless: number | null }>(
      "SELECT max(expiresAt) AS lastEnd, sum(expiresAt IS NULL) AS endless FROM Token " +
        "WHERE accountId = ? AND kind = 'p' AND revokedAt IS NULL AND (expiresAt IS NULL OR expiresAt > ?)",
      accountId,
      now,
    )
    .one();
  return (row.endless ?? 0) > 0 ? null : row.lastEnd;
}

/** Record an agent whose tokens end; false when this warning has it already. */
function insertEnding(sql: SqlStorage, body: Credential.EndingBody): boolean {
  return (
    sql
      .exec(
        "INSERT INTO EndingAgent (endsAt, warning, agentId, login, told) VALUES (?, ?, ?, ?, 0) " +
          "ON CONFLICT (endsAt, warning, agentId) DO NOTHING RETURNING agentId",
        body.endsAt,
        body.warning,
        body.agentId,
        body.login,
      )
      .toArray().length > 0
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

/** Forget the agents whose tokens have ended. */
function pruneEnding(sql: SqlStorage, now: number): void {
  sql.exec("DELETE FROM EndingAgent WHERE endsAt <= ?", now);
}

export {
  countUntold,
  insertEnding,
  markTold,
  pruneEnding,
  selectLastEnd,
  selectWake,
  upsertWake,
};
