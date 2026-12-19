// agent_incident (migrations/listing-incident): the agents stopped by one cause nobody chose, about one
// thing, counted as each goes in or out. Every move is in the transaction that writes the agent's
// row, so the counts are the rows'.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Listing from "./listing.ts";

/** What a listing row says stopped its agent, and what keeps it from counting. */
interface Held {
  readonly incidentCause: string | null;
  readonly incidentAbout: string | null;
  readonly incidentSince: number | null;
  readonly incidentUntil: number | null;
  readonly stoppedAt: number | null;
  readonly revokedAt: number | null;
}

/** The incident a row counts in: none while someone's own stop or revocation stands on its agent. */
function countedOf(row: Held): Listing.Incident | null {
  return row.incidentCause === null ||
    row.incidentAbout === null ||
    row.stoppedAt !== null ||
    row.revokedAt !== null
    ? null
    : {
        cause: row.incidentCause,
        about: row.incidentAbout,
        since: row.incidentSince ?? 0,
        until: row.incidentUntil,
      };
}

function addTotal(sql: SqlStorage, incidents: number, agents: number): void {
  if (incidents === 0 && agents === 0) return;
  sql
    .exec(
      "UPDATE agent_incident_total SET incidents = incidents + ?, agents = agents + ? RETURNING id",
      incidents,
      agents,
    )
    .toArray();
}

/** One more agent: 1 when that's a new incident. */
function enter(sql: SqlStorage, i: Listing.Incident): number {
  const { agents } = sql
    .exec<{ agents: number }>(
      "INSERT INTO agent_incident (cause, about, since, until, agents) VALUES (?, ?, ?, ?, 1) " +
        "ON CONFLICT (cause, about) DO UPDATE SET agents = agents + 1, " +
        "since = min(since, excluded.since), " +
        "until = max(coalesce(until, excluded.until), coalesce(excluded.until, until)) " +
        "RETURNING agents",
      i.cause,
      i.about,
      i.since,
      i.until,
    )
    .one();
  return agents === 1 ? 1 : 0;
}

/** One agent fewer: -1 when it was the last. */
function leave(sql: SqlStorage, i: Listing.Incident): number {
  const left = sql
    .exec(
      "UPDATE agent_incident SET agents = agents - 1 WHERE cause = ? AND about = ? AND agents > 1 " +
        "RETURNING cause",
      i.cause,
      i.about,
    )
    .toArray();
  if (left.length > 0) return 0;
  sql
    .exec(
      "DELETE FROM agent_incident WHERE cause = ? AND about = ? RETURNING cause",
      i.cause,
      i.about,
    )
    .toArray();
  return -1;
}

/** An agent's row went from `before` to `after` (null: it counts in none). */
function move(
  sql: SqlStorage,
  before: Listing.Incident | null,
  after: Listing.Incident | null,
): void {
  if (
    before !== null &&
    after !== null &&
    before.cause === after.cause &&
    before.about === after.about
  ) {
    if (after.until !== null && after.until !== before.until)
      sql
        .exec(
          "UPDATE agent_incident SET until = ? WHERE cause = ? AND about = ? " +
            "AND (until IS NULL OR until < ?) RETURNING cause",
          after.until,
          after.cause,
          after.about,
          after.until,
        )
        .toArray();
    return;
  }
  const gone = before === null ? 0 : leave(sql, before);
  const come = after === null ? 0 : enter(sql, after);
  addTotal(
    sql,
    gone + come,
    (after === null ? 0 : 1) - (before === null ? 0 : 1),
  );
}

/** The `limit` with the most agents, the oldest first among equals. */
function most(
  sql: SqlStorage,
  limit: number,
): (Listing.Incident & { readonly agents: number })[] {
  return sql
    .exec<{
      cause: string;
      about: string;
      since: number;
      until: number | null;
      agents: number;
    }>(
      "SELECT cause, about, since, until, agents FROM agent_incident " +
        "INDEXED BY agent_incident_most ORDER BY agents DESC, since LIMIT ?",
      limit,
    )
    .toArray();
}

/** How many incidents there are, and how many agents they stopped. */
function total(sql: SqlStorage): {
  readonly incidents: number;
  readonly agents: number;
} {
  return sql
    .exec<{ incidents: number; agents: number }>(
      "SELECT incidents, agents FROM agent_incident_total",
    )
    .one();
}

export { countedOf, most, move, total };
