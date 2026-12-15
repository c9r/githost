// The agents aspect's DO SQL: AgentGrant, one row at an agent's object, by primary key.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/agents/0001-initial.sql";
import * as Agents from "./agents.ts";

/** The agents aspect's migrations, spread into the Domain's list. Append only. */
const agentsMigrations: readonly Migration[] = [
  { aspect: "agents", version: 1, name: "initial", sql: migration0001 },
];

type GrantRow = {
  version: number;
  limits: string | null;
};

/** The agent's grant and its version; undefined when the row is missing (not an agent). */
function selectGrant(
  sql: SqlStorage,
  accountId: number,
): Agents.GrantView | undefined {
  const row = sql
    .exec<GrantRow>(
      "SELECT version, limits FROM AgentGrant WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  return {
    version: row.version,
    grant: row.limits === null ? null : Agents.decodeGrant(row.limits),
  };
}

/** Write the agent's grant at `version`, made or replaced. */
function upsertGrant(
  sql: SqlStorage,
  accountId: number,
  view: Agents.GrantView,
): Agents.GrantView {
  const row = sql
    .exec<GrantRow>(
      "INSERT INTO AgentGrant (accountId, version, limits) VALUES (?, ?, ?) " +
        "ON CONFLICT (accountId) DO UPDATE SET version = excluded.version, limits = excluded.limits " +
        "RETURNING version, limits",
      accountId,
      view.version,
      view.grant === null ? null : JSON.stringify(view.grant),
    )
    .one();
  return {
    version: row.version,
    grant: row.limits === null ? null : Agents.decodeGrant(row.limits),
  };
}

export { agentsMigrations as migrations, selectGrant, upsertGrant };
