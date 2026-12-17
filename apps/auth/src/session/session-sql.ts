// The session aspect's DO SQL (migrations/session/0001-initial.sql). At an agent's own object: its
// sessions, their guides and its SessionState row; at an owner's: SessionListed, each agent's compact
// state, usage and budget as told. Ported from the gateway's src/runners/sessions-sql.ts, keyed by account ids. Every
// statement reads by a key or an index; the list is a page, and retention lets go PRUNE_SESSIONS
// sessions a start.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Inbound from "@githost/lib/inbound";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/session/0001-initial.sql";
import migration0002 from "../../migrations/session/0002-renewed-by.sql";
import migration0003 from "../../migrations/session/0003-wake-refused.sql";
import migration0004 from "../../migrations/session/0004-mod-start.sql";
import migration0005 from "../../migrations/session/0005-listed-goal.sql";
import migration0006 from "../../migrations/session/0006-waits-until.sql";
import migration0007 from "../../migrations/session/0007-moment-told.sql";
import migration0008 from "../../migrations/session/0008-prepare.sql";
import migration0009 from "../../migrations/session/0009-remote-control.sql";
import migration0010 from "../../migrations/session/0010-remote-control-url.sql";
import migration0011 from "../../migrations/session/0011-prepare-grant.sql";
import migration0012 from "../../migrations/session/0012-machine.sql";
import { isAgentSize, type AgentSize } from "@githost/lib/agent-size";
import type * as Budget from "../budget/budget.ts";
import * as Session from "./session.ts";

/** The session aspect's migrations, spread into the Domain's list. Append only. */
const sessionMigrations: readonly Migration[] = [
  { aspect: "session", version: 1, name: "initial", sql: migration0001 },
  { aspect: "session", version: 2, name: "renewed-by", sql: migration0002 },
  { aspect: "session", version: 3, name: "wake-refused", sql: migration0003 },
  { aspect: "session", version: 4, name: "mod-start", sql: migration0004 },
  { aspect: "session", version: 5, name: "listed-goal", sql: migration0005 },
  { aspect: "session", version: 6, name: "waits-until", sql: migration0006 },
  { aspect: "session", version: 7, name: "moment-told", sql: migration0007 },
  { aspect: "session", version: 8, name: "prepare", sql: migration0008 },
  {
    aspect: "session",
    version: 9,
    name: "remote-control",
    sql: migration0009,
  },
  {
    aspect: "session",
    version: 10,
    name: "remote-control-url",
    sql: migration0010,
  },
  {
    aspect: "session",
    version: 11,
    name: "prepare-grant",
    sql: migration0011,
  },
  { aspect: "session", version: 12, name: "machine", sql: migration0012 },
];

const COLUMNS =
  "accountId, id, runner, runnerOwnerId, harness, state, since, startedAt, startedBy, goal, " +
  "message, renews, resumes, resumed, freshWhy, nativeId, workdir, endedAt, endedWhy, unheardAt, " +
  "goalSetAt, goalSetBy, goalVersion, endedBy, wokenBy, wokenAt, kept, lastMoveSeq, wakeRefused, cause, waitsUntil, " +
  "remoteControlUrl, activity, activitySince, activityAt, metered";

/** A session row with its guide's columns: the one SELECT every read shares. */
const SELECT =
  "SELECT " +
  COLUMNS.split(", ")
    .map((c) => "s." + c)
    .join(", ") +
  ", g.role AS gRole, g.program AS gProgram, g.commitId AS gCommit, g.files AS gFiles, " +
  "g.cut AS gCut, g.text AS gText, g.setAt AS gSetAt, g.setBy AS gSetBy " +
  "FROM Session s LEFT JOIN SessionGuide g ON g.accountId = s.accountId AND g.session = s.id ";

const STATE_COLUMNS =
  "accountId, state, since, session, heardAt, prunedBefore, listedGeneration, listedDirty";

const LIVE = "('starting', 'running', 'asleep')";

function selectSession(
  sql: SqlStorage,
  ref: Session.Ref,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT + "WHERE s.accountId = ? AND s.id = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/** The session that renewed `ref` (its `renews` is ref's id): the newest, if more than one did. */
function selectRenewedBy(
  sql: SqlStorage,
  ref: Session.Ref,
): Session.RenewedBy | null {
  return (
    sql
      .exec<Session.RenewedBy>(
        "SELECT id, startedAt, startedBy FROM Session WHERE accountId = ? AND renews = ? " +
          "ORDER BY startedAt DESC LIMIT 1",
        ref.accountId,
        ref.id,
      )
      .toArray()[0] ?? null
  );
}

/** The agent's live session (starting, running or asleep): at most one. */
function selectLive(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT + "WHERE s.accountId = ? AND s.state IN " + LIVE + " LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/** The agent's newest session not ended (a renew's new one over the one it stops), if any. */
function selectOpen(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.state <> 'ended' ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/** The agent's newest session, of those kept, whatever its state. */
function selectNewest(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/**
 * The session an agent's calls through githost's own door are: its newest whose calls it counts. One
 * that has ended still takes what its last calls cost.
 */
function selectLastMetered(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.metered = 1 ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/**
 * What a session was doing at `at`, by its own clock: nothing changes when something newer said
 * otherwise, and since when moves only when the activity does. Whether it did.
 */
function setActivity(
  sql: SqlStorage,
  ref: Session.Ref,
  said: { readonly state: Session.Activity; readonly at: number },
  now: number,
): boolean {
  const [moved] = sql
    .exec<{ moved: number }>(
      "UPDATE Session SET activitySince = CASE WHEN activity IS ?1 THEN activitySince ELSE ?2 END, " +
        "activity = ?1, activityAt = ?3 " +
        "WHERE accountId = ?4 AND id = ?5 AND (activityAt IS NULL OR activityAt <= ?3) RETURNING activitySince = ?2 AS moved",
      said.state,
      now,
      said.at,
      ref.accountId,
      ref.id,
    )
    .toArray();
  return moved?.moved === 1;
}

/** When the agent's last session ended, of those kept; null when none has. */
function selectLastEnded(sql: SqlStorage, accountId: number): number | null {
  return sql
    .exec<{ endedAt: number | null }>(
      "SELECT max(endedAt) AS endedAt FROM Session WHERE accountId = ?",
      accountId,
    )
    .one().endedAt;
}

/** The agent's newest session that ran: a conversation was started in it. */
function selectLastRan(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.nativeId IS NOT NULL ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/** A page of the agent's sessions, newest first, started before `before` when given. */
function listSessions(
  sql: SqlStorage,
  accountId: number,
  before: number | null,
  limit: number,
): Session.Val[] {
  return sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.startedAt < ? ORDER BY s.startedAt DESC, s.id DESC LIMIT ?",
      accountId,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map(Session.fromRow);
}

/** Record a session, starting, as `def` says; its goal set at its start by its starter. */
function insertSession(
  sql: SqlStorage,
  def: Session.Def,
  now: number,
): Session.Val {
  sql
    .exec(
      "INSERT INTO Session (" +
        COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, 'starting', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, " +
        "NULL, NULL, ?, ?, 0, NULL, NULL, NULL, NULL, 0, NULL, ?, NULL, NULL, NULL, NULL, NULL, ?) RETURNING id",
      def.accountId,
      def.id,
      def.runner,
      def.runnerOwnerId,
      Session.HARNESS,
      now,
      now,
      def.startedBy,
      def.goal === null ? null : JSON.stringify(def.goal),
      def.message,
      def.renews,
      def.resumes,
      now,
      def.startedBy,
      def.cause === undefined || def.cause === null
        ? null
        : JSON.stringify(def.cause),
      def.metered ? 1 : 0,
    )
    .toArray();
  const session = selectSession(sql, def);
  if (session === undefined) throw new Error("session: the row just written");
  return session;
}

/** How long a mod's start is answered as before: its message's retries are long over by then. */
const MOD_START_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** What this agent answered mod start `key`, if it was asked before (and not 30 days ago). */
function selectModStart(
  sql: SqlStorage,
  accountId: number,
  key: string,
): Session.ModStart | undefined {
  return sql
    .exec<{ key: string; session: string | null; why: string | null }>(
      "SELECT key, session, why FROM ModStart WHERE accountId = ? AND key = ?",
      accountId,
      key,
    )
    .toArray()[0];
}

/**
 * Keep what mod start `answer.key` was answered, unless it was answered already (a repeat racing it):
 * then that first answer stands, and is returned. Those past 30 days go.
 */
function insertModStart(
  sql: SqlStorage,
  accountId: number,
  answer: Session.ModStart,
  now: number,
): Session.ModStart {
  sql.exec(
    "DELETE FROM ModStart WHERE accountId = ? AND at < ?",
    accountId,
    now - MOD_START_KEPT_MS,
  );
  sql.exec(
    "INSERT INTO ModStart (accountId, key, session, why, at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (accountId, key) DO NOTHING",
    accountId,
    answer.key,
    answer.session,
    answer.why,
    now,
  );
  return selectModStart(sql, accountId, answer.key) ?? answer;
}

/** What a move may carry beside its state. */
interface SessionMove {
  /** Ending: why. */
  readonly why?: string | null | undefined;
  readonly nativeId?: string | null | undefined;
  readonly workdir?: string | null | undefined;
  /** Moving to stopping: who asked (its endedBy). */
  readonly by?: number | undefined;
  /** Ending: what its runner kept of its work. */
  readonly kept?: readonly Inbound.KeptWork[] | null | undefined;
}

/**
 * Move a session. Ended is final, and stopping goes only to ended (a late start's answer notes its
 * native id and workdir). The session after, or undefined when nothing changed. Ending lets its
 * guide's text go; which role, program and commit stay.
 */
function moveSession(
  sql: SqlStorage,
  ref: Session.Ref,
  state: Session.State,
  now: number,
  move: SessionMove,
): Session.Val | undefined {
  const before = selectSession(sql, ref);
  if (before === undefined || before.state === "ended") return undefined;
  const to =
    before.state === "stopping" && state !== "ended" ? "stopping" : state;
  const nativeId = move.nativeId ?? null;
  const workdir = move.workdir ?? null;
  if (
    to === before.state &&
    (nativeId === null || nativeId === before.nativeId) &&
    (workdir === null || workdir === before.workdir)
  )
    return undefined;
  const kept =
    move.kept !== undefined && move.kept !== null && move.kept.length > 0
      ? JSON.stringify(move.kept)
      : null;
  sql
    .exec(
      "UPDATE Session SET unheardAt = CASE WHEN state = ? THEN unheardAt ELSE NULL END, " +
        "state = ?, since = CASE WHEN state = ? THEN since ELSE ? END, " +
        "nativeId = coalesce(?, nativeId), workdir = coalesce(?, workdir), " +
        "endedAt = CASE WHEN ? = 'ended' THEN ? ELSE endedAt END, " +
        "endedWhy = CASE WHEN ? = 'ended' THEN ? ELSE endedWhy END, " +
        "endedBy = coalesce(endedBy, ?), kept = coalesce(?, kept) " +
        "WHERE accountId = ? AND id = ? RETURNING id",
      to,
      to,
      to,
      now,
      nativeId,
      workdir,
      to,
      now,
      to,
      move.why ?? null,
      move.by ?? null,
      kept,
      ref.accountId,
      ref.id,
    )
    .toArray();
  if (to === "ended")
    sql
      .exec(
        "UPDATE SessionGuide SET text = '' WHERE accountId = ? AND session = ? RETURNING session",
        ref.accountId,
        ref.id,
      )
      .toArray();
  return selectSession(sql, ref);
}

/** A resuming session's runner answered: it resumed (`why` "resumed"), or started fresh and why. */
function setResumed(sql: SqlStorage, ref: Session.Ref, why: string): void {
  const fresh = why.startsWith("fresh: ") ? why.slice(7) : why;
  sql
    .exec(
      "UPDATE Session SET resumed = ?, freshWhy = ? WHERE accountId = ? AND id = ? " +
        "AND resumes IS NOT NULL AND resumed IS NULL RETURNING id",
      why === "resumed" ? 1 : 0,
      why === "resumed" ? null : fresh,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** Note the outbox seq of a move told: true when it's past the last one (the move is new). */
function advanceMoveSeq(
  sql: SqlStorage,
  ref: Session.Ref,
  seq: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET lastMoveSeq = ? WHERE accountId = ? AND id = ? AND lastMoveSeq < ? " +
          "RETURNING id",
        seq,
        ref.accountId,
        ref.id,
        seq,
      )
      .toArray().length > 0
  );
}

/** What a goal set anew carries. */
interface SessionGoalSet {
  readonly goal: Session.Goal | null;
  readonly message: string | null;
  readonly by: number;
  readonly now: number;
}

/** A live session's goal and first words, set anew: the session after, or undefined if not live. */
function setGoal(
  sql: SqlStorage,
  ref: Session.Ref,
  set: SessionGoalSet,
): Session.Val | undefined {
  const done = sql
    .exec(
      "UPDATE Session SET goal = ?, message = ?, goalSetAt = ?, goalSetBy = ?, " +
        "goalVersion = goalVersion + 1 WHERE accountId = ? AND id = ? AND state IN " +
        LIVE +
        " RETURNING id",
      set.goal === null ? null : JSON.stringify(set.goal),
      set.message,
      set.now,
      set.by,
      ref.accountId,
      ref.id,
    )
    .toArray();
  return done.length === 0 ? undefined : selectSession(sql, ref);
}

/** A running session nothing takes deliveries for: true when newly so. */
function markUnheard(sql: SqlStorage, ref: Session.Ref, now: number): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET unheardAt = ? WHERE accountId = ? AND id = ? AND state = 'running' " +
          "AND unheardAt IS NULL RETURNING id",
        now,
        ref.accountId,
        ref.id,
      )
      .toArray().length > 0
  );
}

/** Something woke it: `by` at `now` ("Woken by …"). True when the live session took it. */
function markWoken(
  sql: SqlStorage,
  ref: Session.Ref,
  by: number,
  now: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET wokenBy = ?, wokenAt = ? WHERE accountId = ? AND id = ? " +
          "AND state IN ('running', 'asleep') RETURNING id",
        by,
        now,
        ref.accountId,
        ref.id,
      )
      .toArray().length > 0
  );
}

/** Its deliveries are taken again: no longer unheard. True when it was. */
function markHeard(sql: SqlStorage, ref: Session.Ref): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET unheardAt = NULL WHERE accountId = ? AND id = ? AND unheardAt IS NOT NULL " +
          "RETURNING id",
        ref.accountId,
        ref.id,
      )
      .toArray().length > 0
  );
}

/** Its runner refused to wake it, and why; null once it has run and slept again. */
function setWakeRefused(
  sql: SqlStorage,
  ref: Session.Ref,
  why: string | null,
): void {
  sql
    .exec(
      "UPDATE Session SET wakeRefused = ? WHERE accountId = ? AND id = ? RETURNING id",
      why,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** Asleep until `until` on its owner's Claude limit; null once that's over, or it ran. */
/**
 * Mark that the home has been told a moment of this session; true when it hadn't been before. One
 * write, which a second call finds already done.
 */
function markMomentTold(
  sql: SqlStorage,
  ref: Session.Ref,
  at: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET momentToldAt = ? WHERE accountId = ? AND id = ? AND momentToldAt IS NULL RETURNING id",
        at,
        ref.accountId,
        ref.id,
      )
      .toArray().length > 0
  );
}

function setWaitsUntil(
  sql: SqlStorage,
  ref: Session.Ref,
  until: number | null,
): void {
  sql
    .exec(
      "UPDATE Session SET waitsUntil = ? WHERE accountId = ? AND id = ? RETURNING id",
      until,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** Put a renewed session back as it was (its renew undone): only from stopping. */
function revertSession(
  sql: SqlStorage,
  ref: Session.Ref,
  state: Session.State,
  since: number,
): void {
  sql
    .exec(
      "UPDATE Session SET state = ?, since = ?, endedBy = NULL WHERE accountId = ? AND id = ? " +
        "AND state = 'stopping' RETURNING id",
      state,
      since,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** What a role set carries: the guide, and who set it when. */
interface SessionGuideSet {
  readonly role: string;
  readonly program: string;
  readonly commit: string;
  readonly files: readonly string[];
  readonly cut: boolean;
  readonly text: string;
  readonly by: number;
  readonly now: number;
}

/**
 * Record (or set anew) a session's role and guide. Set anew, its setAt is later than the last one's
 * even within the same millisecond (MAX(now, last + 1)): what the plugin says the role by.
 */
function upsertGuide(
  sql: SqlStorage,
  ref: Session.Ref,
  set: SessionGuideSet,
): void {
  sql
    .exec(
      "INSERT INTO SessionGuide (accountId, session, role, program, commitId, files, cut, text, " +
        "setAt, setBy) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, session) DO " +
        "UPDATE SET role = excluded.role, program = excluded.program, commitId = excluded.commitId, " +
        "files = excluded.files, cut = excluded.cut, text = excluded.text, " +
        "setAt = MAX(excluded.setAt, SessionGuide.setAt + 1), setBy = excluded.setBy RETURNING setAt",
      ref.accountId,
      ref.id,
      set.role,
      set.program,
      set.commit,
      JSON.stringify(set.files),
      set.cut ? 1 : 0,
      set.text,
      set.now,
      set.by,
    )
    .toArray();
}

/**
 * A session's start or recast still being prepared from the agent's queue (session/prepare): the
 * role whose guide is still to be read, as `by` may, then a start's runner job (JSON, as the ops
 * write it). Gone once both are done.
 */
interface SessionPrepare {
  readonly session: string;
  readonly byId: number;
  readonly byLogin: string;
  /** The starter's owner (an agent's), null for a person: where the Repo finds its grant. */
  readonly byOwner: number | null;
  /** The role whose guide is still to be read; undefined once read, or when there's none. */
  readonly role:
    | { readonly program: string; readonly role: string }
    | undefined;
  /** The runner job still to queue, JSON; undefined for a recast, or once queued. */
  readonly job: string | undefined;
  /** A recast asked at this time, whose line and wake follow its guide; undefined for a start. */
  readonly recast: { readonly at: number; readonly was: string } | undefined;
  readonly askedAt: number;
  readonly giveUpAt: number;
}

type SessionPrepareRow = {
  readonly session: string;
  readonly byId: number;
  readonly byLogin: string;
  readonly byOwner: number | null;
  readonly role: string | null;
  readonly program: string | null;
  readonly job: string | null;
  readonly recastAt: number | null;
  readonly recastWas: string | null;
  readonly askedAt: number;
  readonly giveUpAt: number;
};

/** The session's preparation still to do, if any. */
function selectPrepare(
  sql: SqlStorage,
  ref: Session.Ref,
): SessionPrepare | undefined {
  const row = sql
    .exec<SessionPrepareRow>(
      "SELECT session, byId, byLogin, byOwner, role, program, job, recastAt, recastWas, " +
        "askedAt, giveUpAt " +
        "FROM SessionPrepare WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  return {
    session: row.session,
    byId: row.byId,
    byLogin: row.byLogin,
    byOwner: row.byOwner,
    role:
      row.role === null || row.program === null
        ? undefined
        : { program: row.program, role: row.role },
    job: row.job ?? undefined,
    recast:
      row.recastAt === null
        ? undefined
        : { at: row.recastAt, was: row.recastWas ?? "" },
    askedAt: row.askedAt,
    giveUpAt: row.giveUpAt,
  };
}

/** Write the session's preparation as it stands now (a new one, or what's left of one). */
function upsertPrepare(
  sql: SqlStorage,
  ref: Session.Ref,
  p: SessionPrepare,
): void {
  sql.exec(
    "INSERT INTO SessionPrepare (accountId, session, byId, byLogin, byOwner, role, program, " +
      "job, recastAt, recastWas, askedAt, giveUpAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (accountId, session) DO UPDATE SET byId = excluded.byId, byLogin = excluded.byLogin, " +
      "byOwner = excluded.byOwner, " +
      "role = excluded.role, program = excluded.program, job = excluded.job, " +
      "recastAt = excluded.recastAt, recastWas = excluded.recastWas, askedAt = excluded.askedAt, " +
      "giveUpAt = excluded.giveUpAt",
    ref.accountId,
    ref.id,
    p.byId,
    p.byLogin,
    p.byOwner,
    p.role?.role ?? null,
    p.role?.program ?? null,
    p.job ?? null,
    p.recast?.at ?? null,
    p.recast?.was ?? null,
    p.askedAt,
    p.giveUpAt,
  );
}

/** The session's preparation done, or let go. */
function deletePrepare(sql: SqlStorage, ref: Session.Ref): void {
  sql.exec(
    "DELETE FROM SessionPrepare WHERE accountId = ? AND session = ?",
    ref.accountId,
    ref.id,
  );
}

/** The start key a start by hand recorded on the session; undefined for any other. */
function selectStartKey(sql: SqlStorage, ref: Session.Ref): string | undefined {
  return (
    sql
      .exec<{ startKey: string | null }>(
        "SELECT startKey FROM Session WHERE accountId = ? AND id = ?",
        ref.accountId,
        ref.id,
      )
      .toArray()[0]?.startKey ?? undefined
  );
}

/** Who turned the agent's Remote Control on (migrations/session/0009); undefined while it's off. */
function selectRemoteControlBy(
  sql: SqlStorage,
  accountId: number,
): number | undefined {
  return sql
    .exec<{
      setBy: number;
    }>("SELECT setBy FROM RemoteControl WHERE accountId = ?", accountId)
    .toArray()[0]?.setBy;
}

/** Whether the agent's sessions run under Remote Control. */
function selectRemoteControl(sql: SqlStorage, accountId: number): boolean {
  return selectRemoteControlBy(sql, accountId) !== undefined;
}

/** Turn the agent's Remote Control on (by a person, at a time) or off. */
function setRemoteControl(
  sql: SqlStorage,
  accountId: number,
  on: { readonly by: number; readonly at: number } | undefined,
): void {
  if (on === undefined) {
    sql.exec("DELETE FROM RemoteControl WHERE accountId = ?", accountId);
    return;
  }
  sql.exec(
    "INSERT INTO RemoteControl (accountId, setBy, setAt) VALUES (?, ?, ?) " +
      "ON CONFLICT (accountId) DO UPDATE SET setBy = excluded.setBy, setAt = excluded.setAt",
    accountId,
    on.by,
    on.at,
  );
}

/** Note a live session's Remote Control link: whether it's new to it. */
function setRemoteControlUrl(
  sql: SqlStorage,
  ref: Session.Ref,
  url: string,
): boolean {
  return (
    sql.exec(
      "UPDATE Session SET remoteControlUrl = ? WHERE accountId = ? AND id = ? " +
        "AND state != 'ended' AND remoteControlUrl IS NOT ?",
      url,
      ref.accountId,
      ref.id,
      url,
    ).rowsWritten > 0
  );
}

/** Record what a start by hand was asked (session-ops.ts startKey). */
function setStartKey(sql: SqlStorage, ref: Session.Ref, key: string): void {
  sql.exec(
    "UPDATE Session SET startKey = ? WHERE accountId = ? AND id = ?",
    key,
    ref.accountId,
    ref.id,
  );
}

/** A session's role cleared: it runs with no guide. */
function clearGuide(sql: SqlStorage, ref: Session.Ref): void {
  sql
    .exec(
      "DELETE FROM SessionGuide WHERE accountId = ? AND session = ? RETURNING session",
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** What retention let go: the sessions' ids, and the newest start among them. */
interface SessionPruned {
  readonly ids: readonly string[];
  readonly before: number | null;
}

/**
 * A start that never reached its runner goes as if it hadn't been made, its guide with it: whatever
 * moved it meanwhile (a stop), no job of its was ever queued.
 */
function deleteUnstarted(sql: SqlStorage, ref: Session.Ref): void {
  sql.exec(
    "DELETE FROM Session WHERE accountId = ? AND id = ?",
    ref.accountId,
    ref.id,
  );
  sql.exec(
    "DELETE FROM SessionGuide WHERE accountId = ? AND session = ?",
    ref.accountId,
    ref.id,
  );
}

/**
 * Keep the newest KEEP_SESSIONS: up to PRUNE_SESSIONS ended ones past them go (with their guides),
 * and the state row says from when (prunedBefore). The caller lets their usage go too.
 */
function pruneSessions(sql: SqlStorage, accountId: number): SessionPruned {
  const gone = sql
    .exec<{ id: string; startedAt: number }>(
      "DELETE FROM Session WHERE accountId = ? AND id IN (SELECT id FROM Session WHERE accountId = ? " +
        "AND state = 'ended' ORDER BY startedAt DESC, id DESC LIMIT ? OFFSET ?) RETURNING id, startedAt",
      accountId,
      accountId,
      Session.PRUNE_SESSIONS,
      Session.KEEP_SESSIONS,
    )
    .toArray();
  if (gone.length === 0) return { ids: [], before: null };
  const ids = gone.map((g) => g.id);
  sql
    .exec(
      "DELETE FROM SessionGuide WHERE accountId = ? AND session IN (SELECT value FROM json_each(?)) " +
        "RETURNING session",
      accountId,
      JSON.stringify(ids),
    )
    .toArray();
  const before = Math.max(...gone.map((g) => g.startedAt));
  sql
    .exec(
      "UPDATE SessionState SET prunedBefore = MAX(coalesce(prunedBefore, 0), ?) WHERE accountId = ? " +
        "RETURNING accountId",
      before,
      accountId,
    )
    .toArray();
  return { ids, before };
}

/** The agent's SessionState row, made on first use: no session, nothing heard, nothing told. */
function ensureState(sql: SqlStorage, accountId: number): Session.StateRow {
  sql
    .exec(
      "INSERT INTO SessionState (" +
        STATE_COLUMNS +
        ") VALUES (?, 'none', NULL, NULL, 0, NULL, 0, 0) ON CONFLICT (accountId) DO NOTHING " +
        "RETURNING accountId",
      accountId,
    )
    .toArray();
  return sql
    .exec<Session.StateRow>(
      "SELECT " + STATE_COLUMNS + " FROM SessionState WHERE accountId = ?",
      accountId,
    )
    .one();
}

/** The agent's SessionState row, if it has one. */
function selectState(
  sql: SqlStorage,
  accountId: number,
): Session.StateRow | undefined {
  return sql
    .exec<Session.StateRow>(
      "SELECT " + STATE_COLUMNS + " FROM SessionState WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
}

/** Keep the agent's compact state. */
function writeCompact(
  sql: SqlStorage,
  accountId: number,
  compact: Session.Compact,
): void {
  ensureState(sql, accountId);
  sql
    .exec(
      "UPDATE SessionState SET state = ?, since = ?, session = ? WHERE accountId = ? RETURNING accountId",
      compact.state,
      compact.since,
      compact.session,
      accountId,
    )
    .toArray();
}

/** The latest take notify reported, on the Inbox's clock: only ever later. */
function noteHeard(sql: SqlStorage, accountId: number, at: number): void {
  ensureState(sql, accountId);
  sql
    .exec(
      "UPDATE SessionState SET heardAt = MAX(heardAt, ?) WHERE accountId = ? RETURNING accountId",
      at,
      accountId,
    )
    .toArray();
}

/**
 * A change the owner should hear: the generation goes up, and the mark is set. True when the mark
 * was unset, so the caller enqueues the one session/listed message.
 */
function markListed(sql: SqlStorage, accountId: number): boolean {
  const was = ensureState(sql, accountId);
  sql
    .exec(
      "UPDATE SessionState SET listedGeneration = listedGeneration + 1, listedDirty = 1 " +
        "WHERE accountId = ? RETURNING accountId",
      accountId,
    )
    .toArray();
  return was.listedDirty === 0;
}

/**
 * The owner has generation `generation`: the mark clears, if that's still the generation (a change
 * meanwhile keeps it set). True when it cleared.
 */
function clearListed(
  sql: SqlStorage,
  accountId: number,
  generation: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE SessionState SET listedDirty = 0 WHERE accountId = ? AND listedGeneration = ? " +
          "RETURNING accountId",
        accountId,
        generation,
      )
      .toArray().length > 0
  );
}

/** SessionListed's columns past its key and generation, as selectListed reads them. */
const LISTED_COLUMNS =
  "state, since, session, usageRequests, usageInput, usageOutput, usageCacheCreation, " +
  "usageCacheRead, activity, activitySince, budget, budgetSpent, budgetAllotted, budgetUnpriced, " +
  "budgetExhaustedAt, goal, machineSize, machineLoginOf, machineRepo";

type ListedRow = Session.CompactRow & {
  readonly usageRequests: number | null;
  readonly usageInput: number | null;
  readonly usageOutput: number | null;
  readonly usageCacheCreation: number | null;
  readonly usageCacheRead: number | null;
  readonly activity: string | null;
  readonly activitySince: number | null;
  readonly budget: number | null;
  readonly budgetSpent: number | null;
  readonly budgetAllotted: number | null;
  readonly budgetUnpriced: string | null;
  readonly budgetExhaustedAt: number | null;
  readonly goal: string | null;
};

const isActivity = (value: unknown): value is Session.Activity =>
  value === "working" || value === "idle";

function usageOfRow(row: ListedRow): Session.Listed | null {
  if (row.usageRequests === null) return null;
  return {
    tokens: {
      requests: row.usageRequests,
      input: row.usageInput ?? 0,
      output: row.usageOutput ?? 0,
      cacheCreation: row.usageCacheCreation ?? 0,
      cacheRead: row.usageCacheRead ?? 0,
    },
    activity: isActivity(row.activity) ? row.activity : null,
    activitySince: row.activitySince,
  };
}

function budgetOfRow(row: ListedRow): Budget.State | null {
  if (row.budgetSpent === null) return null;
  const parsed: unknown = JSON.parse(row.budgetUnpriced ?? "[]");
  return {
    budget: row.budget,
    spent: row.budgetSpent,
    allotted: row.budgetAllotted ?? 0,
    unpriced: Array.isArray(parsed)
      ? parsed.filter((u): u is string => typeof u === "string")
      : [],
    exhaustedAt: row.budgetExhaustedAt,
  };
}

/**
 * At an owner: an agent's compact state, usage and budget as its object told them, unless a newer
 * generation is already here. True when it was written.
 */
function upsertListed(
  sql: SqlStorage,
  accountId: number,
  body: Session.ListedBody,
): boolean {
  const { usage, budget } = body;
  return (
    sql
      .exec(
        "INSERT INTO SessionListed (accountId, agentId, generation, " +
          LISTED_COLUMNS +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (accountId, agentId) DO UPDATE SET " +
          "generation = excluded.generation, state = excluded.state, since = excluded.since, " +
          "session = excluded.session, usageRequests = excluded.usageRequests, " +
          "usageInput = excluded.usageInput, usageOutput = excluded.usageOutput, " +
          "usageCacheCreation = excluded.usageCacheCreation, " +
          "usageCacheRead = excluded.usageCacheRead, activity = excluded.activity, " +
          "activitySince = excluded.activitySince, budget = excluded.budget, " +
          "budgetSpent = excluded.budgetSpent, budgetAllotted = excluded.budgetAllotted, " +
          "budgetUnpriced = excluded.budgetUnpriced, " +
          "budgetExhaustedAt = excluded.budgetExhaustedAt, goal = excluded.goal, " +
          "machineSize = excluded.machineSize, machineLoginOf = excluded.machineLoginOf, " +
          "machineRepo = excluded.machineRepo " +
          "WHERE excluded.generation > SessionListed.generation " +
          "RETURNING agentId",
        accountId,
        body.agentId,
        body.generation,
        body.compact.state,
        body.compact.since,
        body.compact.session,
        usage?.tokens.requests ?? null,
        usage?.tokens.input ?? null,
        usage?.tokens.output ?? null,
        usage?.tokens.cacheCreation ?? null,
        usage?.tokens.cacheRead ?? null,
        usage?.activity ?? null,
        usage?.activitySince ?? null,
        budget?.budget ?? null,
        budget?.spent ?? null,
        budget?.allotted ?? null,
        budget === null ? null : JSON.stringify(budget.unpriced),
        budget?.exhaustedAt ?? null,
        body.goal,
        body.machine?.size ?? null,
        body.machine?.loginOf ?? null,
        body.machine?.repo ?? null,
      )
      .toArray().length > 0
  );
}

/** At an owner: an agent as told (its compact state, usage and budget), if it was. */
function selectListed(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
): Session.OwnerListed | undefined {
  const row = sql
    .exec<ListedRow>(
      "SELECT " +
        LISTED_COLUMNS +
        " FROM SessionListed WHERE accountId = ? AND agentId = ?",
      accountId,
      agentId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        session: Session.compactOfRow(row),
        usage: usageOfRow(row),
        budget: budgetOfRow(row),
        goal: row.goal,
      };
}

export type {
  SessionGoalSet as GoalSet,
  SessionGuideSet as GuideSet,
  SessionMove as Move,
  SessionPruned as Pruned,
};
export type { SessionPrepare as Prepare };
// ---- The agent's machine (program#394, GitHub's Codespaces REST)

/** At the agent: its container's size as its last start left it; null with no machine. */
function selectMachine(
  sql: SqlStorage,
  accountId: number,
): { readonly size: AgentSize | null; readonly wokenAt: number | null } {
  const row = sql
    .exec<{
      machineSize: string | null;
      machineWokenAt: number | null;
    }>(
      "SELECT machineSize, machineWokenAt FROM SessionState WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return {
    size: isAgentSize(row?.machineSize) ? row.machineSize : null,
    wokenAt: row?.machineWokenAt ?? null,
  };
}

/** At the agent: a start left it a machine of `size`, or none (null: a start on a computer). True when it changed. */
function setMachineSize(
  sql: SqlStorage,
  accountId: number,
  size: AgentSize | null,
): boolean {
  ensureState(sql, accountId);
  return (
    sql.exec(
      "UPDATE SessionState SET machineSize = ? WHERE accountId = ? AND machineSize IS NOT ?",
      size,
      accountId,
      size,
    ).rowsWritten > 0
  );
}

/** At the agent: someone woke its machine for a visit, at `at`. */
function setMachineWoken(
  sql: SqlStorage,
  accountId: number,
  at: number | null,
): void {
  ensureState(sql, accountId);
  sql.exec(
    "UPDATE SessionState SET machineWokenAt = ? WHERE accountId = ?",
    at,
    accountId,
  );
}

type CodespaceRow = Session.CompactRow & {
  readonly agentId: number;
  readonly machineSize: string;
  readonly machineLoginOf: number | null;
  readonly machineRepo: string | null;
  readonly activitySince: number | null;
};

const CODESPACE_WHERE =
  "WHERE accountId = ? AND machineSize IS NOT NULL " +
  "AND (machineLoginOf IS NULL OR machineLoginOf = ?) " +
  "AND (? IS NULL OR machineRepo = ? COLLATE NOCASE) ";

/**
 * At an owner: a page of its agents that have a machine, by id after `after`, leaving out any that runs on
 * someone else's Claude login than `reader`'s, and only those whose latest goal is in `repo` when given.
 * With how many there are in all, as the same filter counts them.
 */
function selectCodespaces(
  sql: SqlStorage,
  accountId: number,
  q: {
    readonly reader: number;
    readonly repo: string | null;
    readonly after: number;
    readonly limit: number;
  },
): {
  readonly rows: Omit<Session.CodespaceListed, "displayName" | "createdAt">[];
  readonly total: number;
} {
  const rows = sql
    .exec<CodespaceRow>(
      "SELECT agentId, state, since, session, machineSize, machineLoginOf, machineRepo, activitySince " +
        "FROM SessionListed " +
        CODESPACE_WHERE +
        "AND agentId > ? ORDER BY agentId LIMIT ?",
      accountId,
      q.reader,
      q.repo,
      q.repo,
      q.after,
      q.limit,
    )
    .toArray();
  const total = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM SessionListed " + CODESPACE_WHERE,
      accountId,
      q.reader,
      q.repo,
      q.repo,
    )
    .one().n;
  return {
    rows: rows.flatMap((row) =>
      isAgentSize(row.machineSize)
        ? [
            {
              agentId: row.agentId,
              session: Session.compactOfRow(row),
              machine: {
                size: row.machineSize,
                loginOf: row.machineLoginOf,
                repo: row.machineRepo,
              },
              activitySince: row.activitySince,
            },
          ]
        : [],
    ),
    total,
  };
}

/** At an owner: one agent's machine as it told it, if it has one. */
function selectCodespace(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
): Session.MachineListed | undefined {
  const row = sql
    .exec<{
      machineSize: string | null;
      machineLoginOf: number | null;
      machineRepo: string | null;
    }>(
      "SELECT machineSize, machineLoginOf, machineRepo FROM SessionListed WHERE accountId = ? AND agentId = ?",
      accountId,
      agentId,
    )
    .toArray()[0];
  return row === undefined || !isAgentSize(row.machineSize)
    ? undefined
    : {
        size: row.machineSize,
        loginOf: row.machineLoginOf,
        repo: row.machineRepo,
      };
}

export {
  selectLastMetered,
  setActivity,
  setRemoteControlUrl,
  deletePrepare,
  selectPrepare,
  selectStartKey,
  setStartKey,
  selectRemoteControl,
  selectRemoteControlBy,
  setRemoteControl,
  upsertPrepare,
  selectRenewedBy,
  sessionMigrations as migrations,
  advanceMoveSeq,
  clearGuide,
  clearListed,
  ensureState,
  insertSession as insert,
  selectModStart,
  insertModStart,
  listSessions as list,
  markHeard,
  markListed,
  markWoken,
  markUnheard,
  moveSession as move,
  noteHeard,
  pruneSessions as prune,
  deleteUnstarted,
  revertSession as revert,
  selectLastEnded,
  selectNewest,
  selectLastRan,
  selectListed,
  selectLive,
  selectOpen,
  selectSession as select,
  selectState,
  setGoal,
  setResumed,
  setWakeRefused,
  markMomentTold,
  setWaitsUntil,
  upsertGuide,
  upsertListed,
  writeCompact,
  selectMachine,
  setMachineSize,
  setMachineWoken,
  selectCodespaces,
  selectCodespace,
};
