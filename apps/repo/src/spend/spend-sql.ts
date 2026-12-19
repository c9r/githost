// The spend aspect's table (migrations/costs): what each agent spent here from each budget, by what it
// was for.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type * as Spend from "./spend.ts";
import migration0001 from "../../migrations/costs/0001-costs.sql";
import migration0002 from "../../migrations/costs/0002-days.sql";

const costsMigrations: readonly Migration[] = [
  { aspect: "costs", version: 1, name: "costs", sql: migration0001 },
  { aspect: "costs", version: 2, name: "days", sql: migration0002 },
];

/** A kept row: an agent's spend on one thing here from one budget. */
type CostRow = {
  /** "#12" or ":path" for an issue, "kind/rule" for a rule (migrations/costs). */
  readonly subject: string;
  readonly agentId: number;
  readonly budgetId: number;
  readonly ownerId: number;
  readonly microUsd: number;
  readonly at: number;
};

const DAY_MS = 86_400_000;
/** A week: today (UTC) and the six days before it. */
const WEEK_DAYS = 7;

/** The first day of the week `now` is in the last day of, counted from 1970. */
const weekFrom = (now: number): number =>
  Math.floor(now / DAY_MS) - WEEK_DAYS + 1;

/**
 * Keep what an agent has spent on `subject` from one budget: the larger of what's kept and what's told,
 * so a retry, or a message overtaken by a later one, changes nothing.
 */
function put(
  sql: SqlStorage,
  subject: string,
  agentId: number,
  told: Spend.Told,
): void {
  sql.exec(
    "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (subject, agent_id, budget_id) DO UPDATE SET micro_usd = max(micro_usd, excluded.micro_usd), " +
      "at = max(at, excluded.at)",
    subject,
    agentId,
    told.budgetId,
    told.ownerId,
    told.microUsd,
    told.at,
  );
}

/**
 * put, for what a rule here started: what the sum grew by is today's too, and this rule's days before
 * this week go. All by the row's own key. In the caller's transaction or one synchronous turn.
 */
function putRule(
  sql: SqlStorage,
  subject: string,
  agentId: number,
  told: Spend.Told,
  now: number,
): void {
  const key = [subject, agentId, told.budgetId] as const;
  const had = sql
    .exec<{ microUsd: number }>(
      "SELECT micro_usd AS microUsd FROM costs WHERE subject = ? AND agent_id = ? AND budget_id = ?",
      ...key,
    )
    .toArray()[0];
  const grew = told.microUsd - (had?.microUsd ?? 0);
  put(sql, subject, agentId, told);
  if (grew <= 0) return;
  sql.exec(
    "INSERT INTO cost_days (subject, agent_id, budget_id, day, micro_usd) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (subject, agent_id, budget_id, day) DO UPDATE SET micro_usd = micro_usd + excluded.micro_usd",
    ...key,
    weekFrom(now) + WEEK_DAYS - 1,
    grew,
  );
  sql.exec(
    "DELETE FROM cost_days WHERE subject = ? AND agent_id = ? AND budget_id = ? AND day < ?",
    ...key,
    weekFrom(now),
  );
}

/** What a rule's row grew by this week: at most a week's rows, by key. */
function selectWeek(sql: SqlStorage, row: CostRow, now: number): number {
  return sql
    .exec<{ microUsd: number }>(
      "SELECT coalesce(sum(micro_usd), 0) AS microUsd FROM cost_days " +
        "WHERE subject = ? AND agent_id = ? AND budget_id = ? AND day >= ?",
      row.subject,
      row.agentId,
      row.budgetId,
      weekFrom(now),
    )
    .one().microUsd;
}

/** Keep that this funding of a budget is used up; false when this repository had heard already. */
function putSpent(
  sql: SqlStorage,
  subject: string,
  agentId: number,
  body: Spend.SpentBody,
  now: number,
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at, spent_funding) VALUES (?, ?, ?, ?, 0, ?, ?) " +
          "ON CONFLICT (subject, agent_id, budget_id) DO UPDATE SET spent_funding = excluded.spent_funding " +
          "WHERE spent_funding IS NULL OR spent_funding < excluded.spent_funding RETURNING subject",
        subject,
        agentId,
        body.budgetId,
        body.ownerId,
        now,
        body.funded,
      )
      .toArray().length > 0
  );
}

const COLUMNS =
  "subject, agent_id AS agentId, budget_id AS budgetId, owner_id AS ownerId, micro_usd AS microUsd, at";

/** The `limit` largest rows of issues here, or of rules, largest first (the primary key breaks ties). */
function selectTop(
  sql: SqlStorage,
  of: "issues" | "rules",
  limit: number,
): CostRow[] {
  return sql
    .exec<CostRow>(
      `SELECT ${COLUMNS} FROM costs WHERE micro_usd > 0 AND substr(subject, 1, 1) ` +
        (of === "issues" ? "IN" : "NOT IN") +
        " ('#', ':') ORDER BY micro_usd DESC, subject, agent_id, budget_id LIMIT ?",
      limit,
    )
    .toArray();
}

/** One issue's rows, largest first, at most `limit`. */
function selectSubject(
  sql: SqlStorage,
  subject: string,
  limit: number,
): CostRow[] {
  return sql
    .exec<CostRow>(
      `SELECT ${COLUMNS} FROM costs WHERE subject = ? AND micro_usd > 0 ORDER BY micro_usd DESC, agent_id, budget_id LIMIT ?`,
      subject,
      limit,
    )
    .toArray();
}

export type { CostRow };
export {
  costsMigrations as migrations,
  put,
  putRule,
  putSpent,
  selectSubject,
  selectTop,
  selectWeek,
};
