// The sessions aspect's tables: the queue's view of the sessions on its runner, and the agents'
// folders the runner last reported. Only this module writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/runner-queue/sessions/0001-sessions.sql";
import migration0002 from "../../../migrations/runner-queue/sessions/0002-cuts.sql";
import migration0003 from "../../../migrations/runner-queue/sessions/0003-limit-waits.sql";
import migration0004 from "../../../migrations/runner-queue/sessions/0004-remote-control.sql";
import ran0001 from "../../../migrations/runner-queue/ran/0001-ran.sql";
import { ranOnOf, type RanOn } from "@githost/lib/agent-model";
import type { Migration } from "@githost/lib/migrate";
import type * as RunnerQueue from "../runner-queue.ts";

const sessionsMigrations: readonly Migration[] = [
  { aspect: "sessions", version: 1, name: "sessions", sql: migration0001 },
  { aspect: "sessions", version: 2, name: "cuts", sql: migration0002 },
  {
    aspect: "sessions",
    version: 3,
    name: "limit-waits",
    sql: migration0003,
  },
  {
    aspect: "sessions",
    version: 4,
    name: "remote-control",
    sql: migration0004,
  },
];

/** Columns of sessions and of the outbox's table: an aspect of its own, after both. */
const ranMigrations: readonly Migration[] = [
  { aspect: "ran", version: 1, name: "ran", sql: ran0001 },
];

/** Most sessions not ended on one runner (live ones, and those starting or stopping). */
const MAX_LIVE_SESSIONS = 200;
/** How long an ended session stays in the queue's view (the agent's Account keeps the record). */
const ENDED_KEEP_MS = 30 * 86_400_000;

/** A session as stored: the contract's fields, and the login its folder is named by. */
type SessionRow = {
  readonly id: string;
  readonly agentId: number;
  readonly agentLogin: string;
  readonly state: RunnerQueue.SessionState;
  readonly nativeId: string | null;
  readonly since: number;
  readonly why: string | null;
  /** Times in a row its container stopped while it worked (boot/cut-ops.ts). */
  readonly cuts: number;
  /** Times in a row it went to sleep on its owner's Claude usage limit (sessions-ops.ts). */
  readonly limitWaits: number;
  /** Its Remote Control link as its runner last said it; null without one. */
  readonly remoteControlUrl: string | null;
  /** What its newest answer really ran on, as kept (a RanOn's JSON); null until a turn said. */
  readonly ran: string | null;
};

const COLUMNS =
  "session_id AS id, agent_id AS agentId, agent_login AS agentLogin, state, " +
  "native_id AS nativeId, since, why, cuts, limit_waits AS limitWaits, " +
  "remote_control_url AS remoteControlUrl, ran";

const view = (r: SessionRow): RunnerQueue.QueueSession => ({
  id: r.id,
  agentId: r.agentId,
  state: r.state,
  nativeId: r.nativeId,
  since: r.since,
  why: r.why,
});

function selectSession(sql: SqlStorage, id: string): SessionRow | undefined {
  return sql
    .exec<SessionRow>(
      "SELECT " + COLUMNS + " FROM sessions WHERE session_id = ?",
      id,
    )
    .toArray()[0];
}

/** The sessions not ended, oldest first (at most MAX_LIVE_SESSIONS). */
function selectLive(sql: SqlStorage): SessionRow[] {
  return sql
    .exec<SessionRow>(
      "SELECT " +
        COLUMNS +
        " FROM sessions WHERE state != 'ended' ORDER BY since LIMIT ?",
      MAX_LIVE_SESSIONS,
    )
    .toArray();
}

function insertSession(
  sql: SqlStorage,
  s: {
    readonly id: string;
    readonly agentId: number;
    readonly agentLogin: string;
    readonly state: RunnerQueue.SessionState;
    readonly since: number;
    readonly why: string | null;
  },
): SessionRow {
  return sql
    .exec<SessionRow>(
      "INSERT INTO sessions (session_id, agent_id, agent_login, state, since, why) " +
        "VALUES (?, ?, ?, ?, ?, ?) RETURNING " +
        COLUMNS,
      s.id,
      s.agentId,
      s.agentLogin,
      s.state,
      s.since,
      s.why,
    )
    .one();
}

/** Note a native id on a session without moving it (a start answered after its stop was queued). */
function setNativeId(
  sql: SqlStorage,
  id: string,
  nativeId: string,
): SessionRow | undefined {
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET native_id = ? WHERE session_id = ? RETURNING " +
        COLUMNS,
      nativeId,
      id,
    )
    .toArray()[0];
}

/** Note its Remote Control link: the session, only when the link is new to it. */
function setRemoteControlUrl(
  sql: SqlStorage,
  id: string,
  url: string,
): SessionRow | undefined {
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET remote_control_url = ? " +
        "WHERE session_id = ? AND remote_control_url IS NOT ? RETURNING " +
        COLUMNS,
      url,
      id,
      url,
    )
    .toArray()[0];
}

/** Note what its newest answer ran on: the session, only when that's new to it. */
function setRan(
  sql: SqlStorage,
  id: string,
  ran: RanOn,
): SessionRow | undefined {
  const said = JSON.stringify({ model: ran.model, effort: ran.effort });
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET ran = ? WHERE session_id = ? AND ran IS NOT ? RETURNING " +
        COLUMNS,
      said,
      id,
      said,
    )
    .toArray()[0];
}

/** What ran, as a row keeps it. */
function ranOfRow(ran: string | null): RanOn | null {
  return ran === null ? null : (ranOnOf(JSON.parse(ran)) ?? null);
}

/** Set how many times in a row it slept on the usage limit. */
function setLimitWaits(sql: SqlStorage, id: string, waits: number): void {
  sql.exec(
    "UPDATE sessions SET limit_waits = ? WHERE session_id = ?",
    waits,
    id,
  );
}

/** Set how many times in a row it was cut off; the number set. */
function setCuts(sql: SqlStorage, id: string, cuts: number): number {
  sql
    .exec<SessionRow>(
      "UPDATE sessions SET cuts = ? WHERE session_id = ? RETURNING " + COLUMNS,
      cuts,
      id,
    )
    .toArray();
  return cuts;
}

/**
 * Move a session: its state, since (kept when the state is unchanged), its native id (kept when
 * none is given), and why (kept only for ended and running).
 */
function updateState(
  sql: SqlStorage,
  id: string,
  state: RunnerQueue.SessionState,
  now: number,
  nativeId: string | null,
  why: string | null,
): SessionRow | undefined {
  return sql
    .exec<SessionRow>(
      "UPDATE sessions SET state = ?, since = CASE WHEN state = ? THEN since ELSE ? END, " +
        "native_id = coalesce(?, native_id), why = ? WHERE session_id = ? RETURNING " +
        COLUMNS,
      state,
      state,
      now,
      nativeId,
      why,
      id,
    )
    .toArray()[0];
}

/** Ended sessions past ENDED_KEEP_MS go, a few at a time. */
function pruneEnded(sql: SqlStorage, now: number): number {
  return sql
    .exec<{ readonly id: string }>(
      "DELETE FROM sessions WHERE session_id IN (SELECT session_id FROM sessions " +
        "WHERE state = 'ended' AND since < ? LIMIT 20) RETURNING session_id AS id",
      now - ENDED_KEEP_MS,
    )
    .toArray().length;
}

// ---- folders ----

type FolderRow = {
  readonly agent: string;
  readonly bytes: number;
  readonly at: number;
};

/** The runner's folders, replaced whole by a report (at most REPORT_MAX_FOLDERS). */
function replaceFolders(
  sql: SqlStorage,
  folders: readonly { readonly agent: string; readonly bytes: number }[],
  now: number,
): void {
  sql
    .exec<FolderRow>(
      "DELETE FROM folders RETURNING agent_login AS agent, bytes, at",
    )
    .toArray();
  for (const f of folders)
    sql
      .exec<FolderRow>(
        "INSERT INTO folders (agent_login, bytes, at) VALUES (?, ?, ?) " +
          "ON CONFLICT (agent_login) DO UPDATE SET bytes = excluded.bytes " +
          "RETURNING agent_login AS agent, bytes, at",
        f.agent.toLowerCase(),
        f.bytes,
        now,
      )
      .toArray();
}

function removeFolder(sql: SqlStorage, agentLogin: string): void {
  sql
    .exec<FolderRow>(
      "DELETE FROM folders WHERE agent_login = ? RETURNING agent_login AS agent, bytes, at",
      agentLogin.toLowerCase(),
    )
    .toArray();
}

function selectFolders(sql: SqlStorage): FolderRow[] {
  return sql
    .exec<FolderRow>(
      "SELECT agent_login AS agent, bytes, at FROM folders ORDER BY agent_login LIMIT 500",
    )
    .toArray();
}

export type { SessionRow };
export {
  ranMigrations,
  ranOfRow,
  setRan,
  ENDED_KEEP_MS,
  MAX_LIVE_SESSIONS,
  sessionsMigrations as migrations,
  insertSession,
  pruneEnded,
  removeFolder,
  replaceFolders,
  selectFolders,
  selectLive,
  selectSession,
  setCuts,
  setLimitWaits,
  setNativeId,
  setRemoteControlUrl,
  updateState,
  view,
};
