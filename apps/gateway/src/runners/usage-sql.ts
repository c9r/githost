// Usage, an aspect of the Account DO: DO SQL (program projects/runner/notebooks/server.md, "Usage").
//
// What a session's harness says it used, turn by turn: githost's plugin reports each turn's token
// sums by model, and whether the session is working or idle, with the session's own token. Kept
// as reported; a budget (V9, budget-sql.ts) prices what each report adds as it's recorded.
//
// On an agent's Account DO: each session's sums by model, its recent turns' ids (so a retry or a
// late duplicate counts once, even from a plugin that restarted) and its activity; and the agent's sums across all its sessions, kept when
// old sessions go. On a person's or org's: each agent's sums and activity in its list.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "../migrate";
import usage0001 from "../../migrations/usage/0001-usage.sql";

export const migrations: readonly Migration[] = [
  { aspect: "usage", version: 1, name: "usage", sql: usage0001 },
];

/** Turn ids kept per session: far more than a retry or a late duplicate reaches back. */
export const KEEP_TURNS = 64;

/** Most models one report may name. */
export const MAX_MODELS = 8;

export type Activity = "working" | "idle";

/** Most turns one report may carry: the plugin's backlog after failed posts. */
export const MAX_TURNS = 20;

/** Token counts, in the Messages API's terms, and the requests that made them. */
export interface Tokens {
  readonly requests: number;
  readonly input: number;
  readonly output: number;
  readonly cacheCreation: number;
  readonly cacheRead: number;
}

export interface ModelTokens extends Tokens {
  readonly model: string;
}

/** One turn as the plugin reports it. */
export interface Turn {
  /** The plugin's id for the turn: a retry reuses it. */
  readonly turn: string;
  readonly state: Activity;
  /** When the turn ended, as reported (ms). */
  readonly at: number;
  readonly usage: readonly ModelTokens[];
}

/** A session's reports so far: its sums by model, and what it's doing. */
export interface SessionUsage {
  /** Turns recorded. */
  readonly reports: number;
  readonly activity: Activity;
  readonly activitySince: number;
  readonly reportedAt: number;
  readonly models: readonly ModelTokens[];
}

type Db = {
  model: string;
  requests: number;
  input: number;
  output: number;
  cache_creation: number;
  cache_read: number;
};
const COLS = "model, requests, input, output, cache_creation, cache_read";
const tokensOf = (r: Db): ModelTokens => ({
  model: r.model,
  requests: r.requests,
  input: r.input,
  output: r.output,
  cacheCreation: r.cache_creation,
  cacheRead: r.cache_read,
});

const ZERO: Tokens = {
  requests: 0,
  input: 0,
  output: 0,
  cacheCreation: 0,
  cacheRead: 0,
};

/** The sum of `ms` over models. */
export function total(ms: readonly Tokens[]): Tokens {
  return ms.reduce<Tokens>(
    (t, m) => ({
      requests: t.requests + m.requests,
      input: t.input + m.input,
      output: t.output + m.output,
      cacheCreation: t.cacheCreation + m.cacheCreation,
      cacheRead: t.cacheRead + m.cacheRead,
    }),
    ZERO,
  );
}

const SUM =
  "requests = requests + excluded.requests, input = input + excluded.input, output = output + excluded.output, cache_creation = cache_creation + excluded.cache_creation, cache_read = cache_read + excluded.cache_read";
const ADD_SESSION = `INSERT INTO session_usage (session, ${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (session, model) DO UPDATE SET ${SUM}`;
const ADD_AGENT = `INSERT INTO agent_usage (${COLS}) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (model) DO UPDATE SET ${SUM}`;

/**
 * Record a batch of turns on their session and the agent's sums: each turn once (a turn already
 * recorded is a repeat: a retry, or a late duplicate). The session's activity is the state of the
 * latest turn by its time. Call in a transaction. How many were recorded, how many repeats, and
 * what the recorded turns used (a budget prices it).
 */
export function record(
  sql: SqlStorage,
  session: string,
  turns: readonly Turn[],
  now: number,
): { recorded: number; repeats: number; added: ModelTokens[] } {
  let recorded = 0;
  const added: ModelTokens[] = [];
  let repeats = 0;
  let latest: Turn | undefined;
  for (const t of turns) {
    const seen =
      sql
        .exec(
          "SELECT 1 FROM session_turns WHERE session = ? AND turn = ?",
          session,
          t.turn,
        )
        .toArray().length > 0;
    if (seen) {
      repeats++;
      continue;
    }
    recorded++;
    sql.exec(
      "INSERT INTO session_turns (session, turn, at) VALUES (?, ?, ?)",
      session,
      t.turn,
      t.at,
    );
    for (const m of t.usage) {
      const v = [
        m.model,
        m.requests,
        m.input,
        m.output,
        m.cacheCreation,
        m.cacheRead,
      ] as const;
      sql.exec(ADD_SESSION, session, ...v);
      sql.exec(ADD_AGENT, ...v);
      added.push(m);
    }
    if (latest === undefined || t.at >= latest.at) latest = t;
  }
  if (recorded > 0)
    sql.exec(
      "DELETE FROM session_turns WHERE session = ? AND turn IN (SELECT turn FROM session_turns WHERE session = ? ORDER BY at DESC, turn DESC LIMIT -1 OFFSET ?)",
      session,
      session,
      KEEP_TURNS,
    );
  if (latest !== undefined) {
    const last = sql
      .exec<{ activity: string; activity_since: number; activity_at: number }>(
        "SELECT activity, activity_since, activity_at FROM session_reports WHERE session = ?",
        session,
      )
      .toArray()[0];
    const newer = last === undefined || latest.at >= last.activity_at;
    const activity = newer ? latest.state : (last.activity as Activity);
    const since =
      last !== undefined && last.activity === activity
        ? last.activity_since
        : now;
    sql.exec(
      "INSERT INTO session_reports (session, reports, activity, activity_since, activity_at, reported_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (session) DO UPDATE SET reports = reports + excluded.reports, activity = excluded.activity, activity_since = excluded.activity_since, activity_at = excluded.activity_at, reported_at = excluded.reported_at",
      session,
      recorded,
      activity,
      since,
      newer ? latest.at : last.activity_at,
      now,
    );
  }
  // Sessions the record let go (sessions-sql.ts KEEP_SESSIONS): their rows go a few at a time.
  for (const t of ["session_usage", "session_reports", "session_turns"])
    sql.exec(
      `DELETE FROM ${t} WHERE session IN (SELECT DISTINCT x.session FROM ${t} x WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = x.session) LIMIT 5)`,
    );
  return { recorded, repeats, added };
}

/** A session's reports, or null when it has none. */
export function ofSession(
  sql: SqlStorage,
  session: string,
): SessionUsage | null {
  const r = sql
    .exec<{
      reports: number;
      activity: string;
      activity_since: number;
      reported_at: number;
    }>("SELECT * FROM session_reports WHERE session = ?", session)
    .toArray()[0];
  if (r === undefined) return null;
  return {
    reports: r.reports,
    activity: r.activity as Activity,
    activitySince: r.activity_since,
    reportedAt: r.reported_at,
    models: sql
      .exec<Db>(
        `SELECT ${COLS} FROM session_usage WHERE session = ? ORDER BY model`,
        session,
      )
      .toArray()
      .map(tokensOf),
  };
}

/** The agent's sums across all its sessions, by model. */
export function agentTotals(sql: SqlStorage): ModelTokens[] {
  return sql
    .exec<Db>(`SELECT ${COLS} FROM agent_usage ORDER BY model`)
    .toArray()
    .map(tokensOf);
}

/** What an owner's list shows of an agent's usage: its sums and what its session is doing. */
export interface Listed {
  readonly tokens: Tokens;
  readonly activity: Activity | null;
  readonly activitySince: number | null;
}

/** On an owner's Account DO: an agent's usage in its list. */
export function setListed(sql: SqlStorage, login: string, l: Listed): boolean {
  return (
    sql.exec(
      "UPDATE agents SET usage = ?, activity = ?, activity_since = ? WHERE login_lc = ?",
      JSON.stringify(l.tokens),
      l.activity,
      l.activitySince,
      login.toLowerCase(),
    ).rowsWritten > 0
  );
}

/** An owner's list row's usage, as stored (null: none reported). */
export function listedOf(r: {
  usage: string | null;
  activity: string | null;
  activity_since: number | null;
}): Listed | null {
  if (r.usage === null) return null;
  return {
    tokens: JSON.parse(r.usage) as Tokens,
    activity: r.activity as Activity | null,
    activitySince: r.activity_since,
  };
}
