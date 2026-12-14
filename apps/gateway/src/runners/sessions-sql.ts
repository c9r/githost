// Sessions, an aspect of the Account DO: DO SQL (program projects/runner/notebooks/server.md).
//
// On an agent's Account DO: its sessions, each one conversation on one runner, and its compact
// state. This is the record of what is (the runner's queue holds what githost wants on the
// runner): who started it, with what goal and words, on which runner, and how it ended. Session
// tokens will hang off these rows, so the one verify() call can refuse a token the moment its
// session ends. On a person's or org's Account DO: each agent's compact state in its list.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "../migrate";
import sessions0001 from "../../migrations/sessions/0001-sessions.sql";
import sessions0002 from "../../migrations/sessions/0002-unheard.sql";
import sessions0003 from "../../migrations/sessions/0003-goal-set.sql";
import sessions0004 from "../../migrations/sessions/0004-goal-version.sql";
import sessions0005 from "../../migrations/sessions/0005-session-tokens.sql";
import sessions0006 from "../../migrations/sessions/0006-kept.sql";
import sessions0007 from "../../migrations/sessions/0007-listed-runner.sql";
import sessions0008 from "../../migrations/sessions/0008-agents-by-creator.sql";
import sessions0009 from "../../migrations/sessions/0009-guides.sql";
import sessions0010 from "../../migrations/sessions/0010-resume.sql";
import sessions0011 from "../../migrations/sessions/0011-pruned.sql";
import type { Goal, KeptWork, SessionState } from "./runners";
import type { SessionUsage } from "./usage-sql";

export const migrations: readonly Migration[] = [
  { aspect: "sessions", version: 1, name: "sessions", sql: sessions0001 },
  { aspect: "sessions", version: 2, name: "unheard", sql: sessions0002 },
  { aspect: "sessions", version: 3, name: "goal-set", sql: sessions0003 },
  { aspect: "sessions", version: 4, name: "goal-version", sql: sessions0004 },
  { aspect: "sessions", version: 5, name: "session-tokens", sql: sessions0005 },
  { aspect: "sessions", version: 6, name: "kept", sql: sessions0006 },
  { aspect: "sessions", version: 7, name: "listed-runner", sql: sessions0007 },
  {
    aspect: "sessions",
    version: 8,
    name: "agents-by-creator",
    sql: sessions0008,
  },
  { aspect: "sessions", version: 9, name: "guides", sql: sessions0009 },
  { aspect: "sessions", version: 10, name: "resume", sql: sessions0010 },
  { aspect: "sessions", version: 11, name: "pruned", sql: sessions0011 },
];

/** Sessions an agent keeps (newest); older ended ones go as new ones start. */
export const KEEP_SESSIONS = 200;

/** A session as the agent's record keeps it. */
export interface SessionRow {
  readonly id: string;
  readonly runner: string;
  readonly runnerOwner: string;
  readonly harness: string;
  readonly state: SessionState;
  readonly since: number;
  readonly startedAt: number;
  readonly startedBy: string;
  readonly goal: Goal | null;
  readonly message: string | null;
  /** The session this one renewed (a fresh start), if any. */
  readonly renews: string | null;
  /** The stopped session whose conversation this one resumes (V8a), if any. */
  readonly resumes: string | null;
  /** Whether it did: null until its runner answers, or for a session that resumes none. */
  readonly resumed: boolean | null;
  /** It started fresh instead: the runner's why. */
  readonly freshWhy: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly endedAt: number | null;
  readonly endedWhy: string | null;
  /** Running, but notify says nothing takes its deliveries (since when); null once it moves. */
  readonly unheardAt: number | null;
  /** When the goal (and message) was last set, and by whom: at start, started_at and started_by. */
  readonly goalSetAt: number;
  readonly goalSetBy: string;
  /** Times the goal was set anew: 0 at start. */
  readonly goalVersion: number;
  /** Who asked it to end (stop, renew): null when the runner ended it, or it hasn't. */
  readonly endedBy: string | null;
  /** What its runner kept of its work when it ended: each repository's ended branch, or why not. */
  readonly kept: readonly KeptWork[] | null;
  /** Its transcript, as a listing shows it (transcripts-sql.ts); absent elsewhere. */
  readonly transcript?: {
    readonly bytes: number;
    readonly keptFrom: number;
    readonly final: boolean;
  } | null;
  /** What its harness reported it used (usage-sql.ts), as a listing shows it; absent elsewhere. */
  readonly usage?: SessionUsage | null;
  /** Its role and guide (guide.ts), as a listing shows it; absent elsewhere. */
  readonly guide?: GuideRow | null;
}

/** A session's role and guide as kept: the text only while it lives. */
export interface GuideRow {
  readonly role: string;
  readonly program: string;
  readonly commit: string;
  readonly files: readonly string[];
  readonly cut: boolean;
  /** Null once the session ended. */
  readonly text: string | null;
  readonly setAt: number;
  readonly setBy: string;
}

/**
 * Record (or set anew) a session's role and guide. Set anew, its `set_at` is later than the last
 * one's even within the same millisecond: what the plugin says the role by (sessions-routes.ts,
 * guideOut).
 */
export function setGuide(
  sql: SqlStorage,
  session: string,
  g: {
    role: string;
    program: string;
    commit: string;
    files: readonly string[];
    cut: boolean;
    text: string;
  },
  by: string,
  now: number,
): void {
  sql.exec(
    "INSERT INTO session_guides (session, role, program, commit_id, files, cut, text, set_at, set_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (session) DO UPDATE SET role = excluded.role, program = excluded.program, commit_id = excluded.commit_id, files = excluded.files, cut = excluded.cut, text = excluded.text, set_at = MAX(excluded.set_at, session_guides.set_at + 1), set_by = excluded.set_by",
    session,
    g.role,
    g.program,
    g.commit,
    JSON.stringify(g.files),
    g.cut ? 1 : 0,
    g.text,
    now,
    by,
  );
}

/** A session's role and guide, or null when it was started without a role. */
/** A session's role cleared: it runs with no guide. */
export function clearGuide(sql: SqlStorage, session: string): void {
  sql.exec("DELETE FROM session_guides WHERE session = ?", session);
}

export function guideOf(sql: SqlStorage, session: string): GuideRow | null {
  const r = sql
    .exec<{
      role: string;
      program: string;
      commit_id: string;
      files: string;
      cut: number;
      text: string | null;
      set_at: number;
      set_by: string;
    }>("SELECT * FROM session_guides WHERE session = ?", session)
    .toArray()[0];
  if (r === undefined) return null;
  return {
    role: r.role,
    program: r.program,
    commit: r.commit_id,
    files: JSON.parse(r.files) as string[],
    cut: r.cut !== 0,
    text: r.text,
    setAt: r.set_at,
    setBy: r.set_by,
  };
}

/**
 * What lists show of an agent: its live session's state and since when, `unheard` for a running
 * one nothing is taking deliveries for, or `none` since its last ended.
 */
export interface Compact {
  readonly state: SessionState | "unheard" | "none";
  readonly since: number | null;
  readonly session: string | null;
}

type Db = {
  id: string;
  runner: string;
  runner_owner: string;
  harness: string;
  state: string;
  since: number;
  started_at: number;
  started_by: string;
  goal: string | null;
  message: string | null;
  renews: string | null;
  resumes: string | null;
  resumed: number | null;
  fresh_why: string | null;
  native_id: string | null;
  workdir: string | null;
  ended_at: number | null;
  ended_why: string | null;
  unheard_at: number | null;
  goal_set_at: number | null;
  goal_set_by: string | null;
  goal_version: number;
  ended_by: string | null;
  kept: string | null;
};

const rowOf = (r: Db): SessionRow => ({
  id: r.id,
  runner: r.runner,
  runnerOwner: r.runner_owner,
  harness: r.harness,
  state: r.state as SessionState,
  since: r.since,
  startedAt: r.started_at,
  startedBy: r.started_by,
  goal: r.goal !== null ? (JSON.parse(r.goal) as Goal) : null,
  message: r.message,
  renews: r.renews,
  resumes: r.resumes,
  resumed: r.resumed === null ? null : r.resumed !== 0,
  freshWhy: r.fresh_why,
  nativeId: r.native_id,
  workdir: r.workdir,
  endedAt: r.ended_at,
  endedWhy: r.ended_why,
  unheardAt: r.unheard_at,
  goalSetAt: r.goal_set_at ?? r.started_at,
  goalSetBy: r.goal_set_by ?? r.started_by,
  goalVersion: r.goal_version,
  endedBy: r.ended_by,
  kept: r.kept !== null ? (JSON.parse(r.kept) as KeptWork[]) : null,
});

export function get(sql: SqlStorage, id: string): SessionRow | undefined {
  const r = sql
    .exec<Db>("SELECT * FROM sessions WHERE id = ?", id)
    .toArray()[0];
  return r === undefined ? undefined : rowOf(r);
}

/** The live session (starting, running or asleep), if any. */
export function live(sql: SqlStorage): SessionRow | undefined {
  const r = sql
    .exec<Db>(
      "SELECT * FROM sessions WHERE state IN ('starting', 'running', 'asleep') LIMIT 1",
    )
    .toArray()[0];
  return r === undefined ? undefined : rowOf(r);
}

/**
 * The newest start among the ended sessions retention has let go (KEEP_SESSIONS), or undefined
 * when none has gone: a session that started at or before it may be missing from the list.
 */
export function prunedBefore(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ before: number }>("SELECT before FROM sessions_pruned")
    .toArray()[0]?.before;
}

/** Newest first, at most `limit` (≤ 100), before `before` (started_at) when given. */
export function list(
  sql: SqlStorage,
  limit: number,
  before?: number,
): SessionRow[] {
  return sql
    .exec<Db>(
      "SELECT * FROM sessions WHERE started_at < ? ORDER BY started_at DESC, id DESC LIMIT ?",
      before ?? Number.MAX_SAFE_INTEGER,
      Math.max(1, Math.min(limit, 100)),
    )
    .toArray()
    .map(rowOf);
}

export function insert(
  sql: SqlStorage,
  s: {
    id: string;
    runner: string;
    runnerOwner: string;
    startedBy: string;
    goal: Goal | null;
    message: string | null;
    renews: string | null;
    resumes?: string | null | undefined;
    now: number;
  },
): void {
  sql.exec(
    "INSERT INTO sessions (id, runner, runner_owner, state, since, started_at, started_by, goal, message, renews, resumes) VALUES (?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?)",
    s.id,
    s.runner,
    s.runnerOwner,
    s.now,
    s.now,
    s.startedBy,
    s.goal !== null ? JSON.stringify(s.goal) : null,
    s.message,
    s.renews,
    s.resumes ?? null,
  );
  // Keep the newest KEEP_SESSIONS: a few ended ones go each time one starts, and the list says
  // from when (prunedBefore).
  const gone = sql
    .exec<{ started_at: number }>(
      "DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE state = 'ended' ORDER BY started_at DESC LIMIT 10 OFFSET ?) RETURNING started_at",
      KEEP_SESSIONS,
    )
    .toArray();
  if (gone.length > 0)
    sql.exec(
      "INSERT INTO sessions_pruned (one, before) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET before = max(before, excluded.before)",
      Math.max(...gone.map((g) => g.started_at)),
    );
  sql.exec(
    "DELETE FROM session_guides WHERE session IN (SELECT g.session FROM session_guides g WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = g.session) LIMIT 10)",
  );
}

/**
 * Move a session. Ended is final, and stopping goes only to ended (a late start's answer notes
 * its native id and workdir). The row after, or undefined when nothing changed.
 */
export function move(
  sql: SqlStorage,
  id: string,
  state: SessionState,
  now: number,
  o: {
    why?: string | null | undefined;
    nativeId?: string | null | undefined;
    workdir?: string | null | undefined;
    /** Who asked it to stop (moving to stopping): its ended_by. */
    by?: string | undefined;
    /** Ending: what its runner kept of its work. */
    kept?: readonly KeptWork[] | null | undefined;
  } = {},
): SessionRow | undefined {
  const before = get(sql, id);
  if (before === undefined || before.state === "ended") return undefined;
  const to =
    before.state === "stopping" && state !== "ended" ? "stopping" : state;
  const nativeId = o.nativeId ?? null;
  const workdir = o.workdir ?? null;
  if (
    to === before.state &&
    (nativeId === null || nativeId === before.nativeId) &&
    (workdir === null || workdir === before.workdir)
  )
    return undefined;
  sql.exec(
    `UPDATE sessions SET unheard_at = CASE WHEN state = ? THEN unheard_at ELSE NULL END,
       state = ?, since = CASE WHEN state = ? THEN since ELSE ? END,
       native_id = coalesce(?, native_id), workdir = coalesce(?, workdir),
       ended_at = CASE WHEN ? = 'ended' THEN ? ELSE ended_at END,
       ended_why = CASE WHEN ? = 'ended' THEN ? ELSE ended_why END,
       ended_by = coalesce(ended_by, ?),
       kept = coalesce(?, kept)
     WHERE id = ?`,
    to,
    to,
    to,
    now,
    nativeId,
    workdir,
    to,
    now,
    to,
    o.why ?? null,
    o.by ?? null,
    o.kept !== undefined && o.kept !== null && o.kept.length > 0
      ? JSON.stringify(o.kept)
      : null,
    id,
  );
  // Ended: its guide's text goes; which role, program and commit stay.
  if (to === "ended")
    sql.exec("UPDATE session_guides SET text = NULL WHERE session = ?", id);
  return get(sql, id);
}

/** A resuming session's runner answered: it resumed (`why` "resumed"), or started fresh and why. */
export function setResumed(sql: SqlStorage, id: string, why: string): void {
  const fresh = why.startsWith("fresh: ") ? why.slice(7) : null;
  sql.exec(
    "UPDATE sessions SET resumed = ?, fresh_why = ? WHERE id = ? AND resumes IS NOT NULL AND resumed IS NULL",
    why === "resumed" ? 1 : 0,
    why === "resumed" ? null : (fresh ?? why),
    id,
  );
}

/** A live session's goal and first words, set anew by `by`. False if it isn't live. */
export function setGoal(
  sql: SqlStorage,
  id: string,
  o: { goal: Goal | null; message: string | null; by: string; now: number },
): boolean {
  return (
    sql.exec(
      "UPDATE sessions SET goal = ?, message = ?, goal_set_at = ?, goal_set_by = ?, goal_version = goal_version + 1 WHERE id = ? AND state IN ('starting', 'running', 'asleep')",
      o.goal !== null ? JSON.stringify(o.goal) : null,
      o.message,
      o.now,
      o.by,
      id,
    ).rowsWritten > 0
  );
}

/** A running session nothing takes deliveries for: true when newly so. */
export function markUnheard(sql: SqlStorage, id: string, now: number): boolean {
  return (
    sql.exec(
      "UPDATE sessions SET unheard_at = ? WHERE id = ? AND state = 'running' AND unheard_at IS NULL",
      now,
      id,
    ).rowsWritten > 0
  );
}

/** Its deliveries are taken again: no longer unheard. True when it was. */
export function markHeard(sql: SqlStorage, id: string): boolean {
  return (
    sql.exec(
      "UPDATE sessions SET unheard_at = NULL WHERE id = ? AND unheard_at IS NOT NULL",
      id,
    ).rowsWritten > 0
  );
}

/** Put a session back as it was (a renew the runner refused): only from stopping. */
export function revert(
  sql: SqlStorage,
  r: { id: string; state: SessionState; since: number },
): void {
  sql.exec(
    "UPDATE sessions SET state = ?, since = ? WHERE id = ? AND state = 'stopping'",
    r.state,
    r.since,
    r.id,
  );
}

/** The agent's compact state, as kept. */
export function compact(sql: SqlStorage): Compact {
  const r = sql
    .exec<{ state: string; since: number; session: string | null }>(
      "SELECT state, since, session FROM session_state WHERE k = 1",
    )
    .toArray()[0];
  return r === undefined
    ? { state: "none", since: null, session: null }
    : {
        state: r.state as Compact["state"],
        since: r.since,
        session: r.session,
      };
}

/**
 * Recompute the compact state from the sessions: the newest session not ended (a renew's new one
 * over the one it stops), else `none` since the last ended. Returns it when it changed.
 */
export function recompact(sql: SqlStorage): Compact | undefined {
  const before = compact(sql);
  const open = sql
    .exec<Db>(
      "SELECT * FROM sessions WHERE state != 'ended' ORDER BY started_at DESC, id DESC LIMIT 1",
    )
    .toArray()[0];
  let next: Compact;
  if (
    open !== undefined &&
    open.state === "running" &&
    open.unheard_at !== null
  )
    next = { state: "unheard", since: open.unheard_at, session: open.id };
  else if (open !== undefined)
    next = {
      state: open.state as SessionState,
      since: open.since,
      session: open.id,
    };
  else {
    const last = sql
      .exec<{ ended_at: number | null }>(
        "SELECT max(ended_at) AS ended_at FROM sessions",
      )
      .toArray()[0];
    next = { state: "none", since: last?.ended_at ?? null, session: null };
  }
  if (
    next.state === before.state &&
    next.since === before.since &&
    next.session === before.session
  )
    return undefined;
  sql.exec(
    "INSERT INTO session_state (k, state, since, session) VALUES (1, ?, ?, ?) ON CONFLICT (k) DO UPDATE SET state = excluded.state, since = excluded.since, session = excluded.session",
    next.state,
    next.since ?? 0,
    next.session,
  );
  return next;
}

/** On an owner's Account DO: an agent's compact state in its list. False if it isn't listed here. */
export function setListed(
  sql: SqlStorage,
  login: string,
  c: Compact,
  runner: string | null,
): boolean {
  return (
    sql.exec(
      "UPDATE agents SET session_state = ?, session_since = ?, session_runner = ? WHERE login_lc = ?",
      c.state,
      c.since,
      c.state === "none" ? null : runner,
      login.toLowerCase(),
    ).rowsWritten > 0
  );
}

/** Expired session tokens one mint deletes. */
const PRUNE_TOKENS = 20;

/** Keep a session token's hash; expired ones go a few at a time. */
export function addToken(
  sql: SqlStorage,
  hash: string,
  session: string,
  now: number,
  expiresAt: number,
): void {
  sql.exec(
    "DELETE FROM session_tokens WHERE hash IN (SELECT hash FROM session_tokens WHERE expires_at <= ? LIMIT ?)",
    now,
    PRUNE_TOKENS,
  );
  sql.exec(
    "INSERT INTO session_tokens (hash, session, created_at, expires_at) VALUES (?, ?, ?, ?)",
    hash,
    session,
    now,
    expiresAt,
  );
}

/** The session a token stands for, if it hasn't expired and the session hasn't ended. */
export function tokenSession(
  sql: SqlStorage,
  hash: string,
  now: number,
  /** Only a stopping session's (a retired agent's last push of its work). */
  stopping = false,
): string | undefined {
  return sql
    .exec<{ session: string }>(
      `SELECT t.session FROM session_tokens t JOIN sessions s ON s.id = t.session
       WHERE t.hash = ? AND t.expires_at > ? AND s.state ${stopping ? "= 'stopping'" : "!= 'ended'"}`,
      hash,
      now,
    )
    .toArray()[0]?.session;
}
