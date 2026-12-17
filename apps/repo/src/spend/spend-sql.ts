// The spend aspect's table (migrations/costs): what each agent spent here from each budget, by what it
// was for.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type * as Spend from "./spend.ts";
import migration0001 from "../../migrations/costs/0001-costs.sql";

const costsMigrations: readonly Migration[] = [
  { aspect: "costs", version: 1, name: "costs", sql: migration0001 },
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

/**
 * Keep what an agent has spent on `subject` from one budget: the larger of what's kept and what's told,
 * so a retry, or a message overtaken by a later one, changes nothing.
 */
function put(
  sql: SqlStorage,
  subject: string,
  agentId: number,
  totals: {
    readonly microUsd: number;
    readonly turns: number;
    readonly lastAt: number;
  },
): void {
  sql.exec(
    "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (subject, agent_id, budget_id) DO UPDATE SET micro_usd = max(micro_usd, excluded.micro_usd), " +
      "at = max(at, excluded.at)",
    subject,
    agentId,
    totals.microUsd,
    totals.turns,
    totals.lastAt,
  );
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
  "issue, agent_id AS agentId, micro_usd AS microUsd, turns, last_at AS lastAt";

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
  putSpent,
  selectSubject,
  selectTop,
};
