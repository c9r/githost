// The session aspect's DO SQL (migrations/session/0001-initial.sql). At an agent's own object: its
// sessions, their guides and its SessionState row; at an owner's, nothing: an agent's compact
// state, usage and budget as told are its listing row (agents-sql.ts, putListing). Ported from the gateway's src/runners/sessions-sql.ts, keyed by account ids. Every
// statement reads by a key or an index; the list is a page, and retention lets go PRUNE_SESSIONS
// sessions a start.
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  ModelChoice,
  RanOn,
  RunsOn,
  RunsOnFrom,
} from "@githost/lib/agent-model";
import type * as Inbound from "@githost/lib/inbound";
import type { Migration } from "@githost/lib/migrate";
import modelChoice0001 from "../../migrations/model-choice/0001-model-choice.sql";
import ran0001 from "../../migrations/ran/0001-ran.sql";
import modelLimit0001 from "../../migrations/model-limit/0001-prepare-limit.sql";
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
import migration0012 from "../../migrations/session/0012-listed-folds.sql";
import migration0013 from "../../migrations/session/0013-activity.sql";
import stopped0001 from "../../migrations/session-stopped/0001-stopped.sql";
import woken0001 from "../../migrations/session-woken/0001-woken-from.sql";
import from0001 from "../../migrations/session-from/0001-initial.sql";
import causes0001 from "../../migrations/session-causes/0001-failed-causes.sql";
import codespace0001 from "../../migrations/session-codespace/0001-machine.sql";
import { isAgentSize, type AgentSize } from "@githost/lib/agent-size";
import { isMachineState, type MachineState } from "@githost/lib/machine-state";
import canceled0001 from "../../migrations/session-canceled/0001-stopping-at.sql";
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
  { aspect: "session", version: 12, name: "listed-folds", sql: migration0012 },
  { aspect: "session", version: 13, name: "activity", sql: migration0013 },
  // Columns of SessionState: an aspect of its own, after the table it adds to.
  { aspect: "session-stopped", version: 1, name: "stopped", sql: stopped0001 },
  // A column of Session, its own aspect likewise.
  { aspect: "session-woken", version: 1, name: "woken-from", sql: woken0001 },
  // Columns of Session: an aspect of its own, after the table it adds to.
  {
    aspect: "model-choice",
    version: 1,
    name: "model-choice",
    sql: modelChoice0001,
  },
  { aspect: "ran", version: 1, name: "ran", sql: ran0001 },
  // Columns of SessionState: an aspect of its own, after the table it adds to.
  {
    aspect: "session-codespace",
    version: 1,
    name: "machine",
    sql: codespace0001,
  },
  // Columns of SessionPrepare: an aspect of its own, after the table it adds to.
  {
    aspect: "model-limit",
    version: 1,
    name: "prepare-limit",
    sql: modelLimit0001,
  },
  // A column of Session, its own aspect likewise.
  {
    aspect: "session-canceled",
    version: 1,
    name: "stopping-at",
    sql: canceled0001,
  },
];

/**
 * Failed turns' stored words made causes: an aspect of its own, after session's, so it runs on
 * every object whatever numbers that aspect's record already holds. Append only.
 */
const causesMigrations: readonly Migration[] = [
  {
    aspect: "session-causes",
    version: 1,
    name: "failed-causes",
    sql: causes0001,
  },
];

/**
 * When a conversation that began in an earlier session did (SessionFrom): an aspect of its own, after
 * session's, so it runs on every object whatever numbers that aspect's record holds. Append only.
 */
const fromMigrations: readonly Migration[] = [
  { aspect: "session-from", version: 1, name: "initial", sql: from0001 },
];

const COLUMNS =
  "accountId, id, runner, runnerOwnerId, harness, state, since, startedAt, startedBy, goal, " +
  "message, renews, resumes, resumed, freshWhy, nativeId, workdir, endedAt, endedWhy, unheardAt, " +
  "goalSetAt, goalSetBy, goalVersion, endedBy, wokenBy, wokenAt, wokenFrom, kept, lastMoveSeq, wakeRefused, cause, waitsUntil, " +
  "remoteControlUrl, activity, activitySince, activityAt, metered, " +
  "model, effort, modelFrom, effortFrom, ranModel, ranEffort";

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
  "accountId, state, since, session, heardAt, prunedBefore, listedGeneration, listedDirty, " +
  "stopped, heldAt";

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

/** When someone asked this ended session to stop; when it ended, for one stopped before that was kept. */
function selectStoppedAt(
  sql: SqlStorage,
  ref: Session.Ref,
): number | undefined {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT coalesce(stoppingAt, endedAt) AS at FROM Session WHERE accountId = ? AND id = ?",
        ref.accountId,
        ref.id,
      )
      .toArray()[0]?.at ?? undefined
  );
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
 * A session some runner holds, not one on a person's own machine (Machine.onMachine), which has no
 * runner to ask and no folder githost keeps.
 */
const ON_RUNNER = "AND s.runner NOT GLOB 'machine:*' ";

/** The agent's newest session on a runner, whose folder for it is there. */
function selectNewestOnRunner(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? " +
        ON_RUNNER +
        "ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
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

/** The agent's newest session that ran on a runner: a conversation was started in it. */
function selectLastRan(
  sql: SqlStorage,
  accountId: number,
): Session.Val | undefined {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND s.nativeId IS NOT NULL " +
        ON_RUNNER +
        "ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Session.fromRow(row);
}

/**
 * The goal the agent's last session had, for a start that names none. One on a person's own machine
 * starts without one, so it's passed over unless it was given one since.
 */
function selectLastGoal(
  sql: SqlStorage,
  accountId: number,
): Session.Val["goal"] {
  const row = sql
    .exec<Session.Row>(
      SELECT +
        "WHERE s.accountId = ? AND (s.goal IS NOT NULL OR s.runner NOT GLOB 'machine:*') " +
        "ORDER BY s.startedAt DESC, s.id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? null : Session.fromRow(row).goal;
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
        "NULL, NULL, ?, ?, 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, NULL, NULL) RETURNING id",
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
      def.chosen?.model ?? null,
      def.chosen?.effort ?? null,
      typeof def.chosen?.model === "string" ? "chosen" : null,
      typeof def.chosen?.effort === "string" ? "chosen" : null,
    )
    .toArray();
  if (def.resumes !== null) goesOnFrom(sql, def, def.resumes);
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

/**
 * How long a running session went without anything taking its messages, and what ended that: a listen,
 * or the state it moved to. Clearing `unheardAt` erases its time, so this line is its only record. It
 * names no one.
 */
function logUnheard(
  unheardAt: number | null,
  until: number,
  cleared: "listen" | Session.State,
): void {
  if (unheardAt === null) return;
  console.info("session/unheard: cleared", {
    ms: Math.max(until - unheardAt, 0),
    cleared,
  });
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
        "endedBy = coalesce(endedBy, ?), kept = coalesce(?, kept), " +
        "stoppingAt = CASE WHEN ? = 'stopping' THEN coalesce(stoppingAt, ?) ELSE stoppingAt END " +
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
      to,
      now,
      ref.accountId,
      ref.id,
    )
    .toArray();
  if (to !== before.state) logUnheard(before.unheardAt, now, to);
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

/**
 * When the session's conversation began: as it started, or when an earlier one it goes on with did.
 * Undefined for no such session.
 */
function selectFrom(sql: SqlStorage, ref: Session.Ref): number | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT min(s.startedAt, coalesce(f.at, s.startedAt)) AS at FROM Session AS s " +
        "LEFT JOIN SessionFrom AS f ON f.accountId = s.accountId AND f.session = s.id " +
        "WHERE s.accountId = ? AND s.id = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0]?.at;
}

/** The session's conversation holds something from `at`: it began then, unless it's known to be older. */
function beganBy(sql: SqlStorage, ref: Session.Ref, at: number): void {
  const known = selectFrom(sql, ref);
  if (known === undefined || known <= at) return;
  sql.exec(
    "INSERT INTO SessionFrom (accountId, session, at) VALUES (?, ?, ?) " +
      "ON CONFLICT (accountId, session) DO UPDATE SET at = excluded.at",
    ref.accountId,
    ref.id,
    at,
  );
}

/** The session goes on with `earlier`'s conversation, so it began when that one did. */
function goesOnFrom(sql: SqlStorage, ref: Session.Ref, earlier: string): void {
  // One no longer kept: how old it was isn't known, so it's taken as older than anything.
  const at = selectFrom(sql, { accountId: ref.accountId, id: earlier }) ?? 0;
  beganBy(sql, ref, at);
}

/**
 * The oldest start of the agent's sessions, but `ref`, of Claude Code's conversation `nativeId`: one
 * resumed on a person's own machine is the same one. Among the sessions kept, at most KEEP_SESSIONS.
 */
function selectNativeFrom(
  sql: SqlStorage,
  ref: Session.Ref,
  nativeId: string,
): number | undefined {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT min(min(s.startedAt, coalesce(f.at, s.startedAt))) AS at FROM Session AS s " +
          "LEFT JOIN SessionFrom AS f ON f.accountId = s.accountId AND f.session = s.id " +
          "WHERE s.accountId = ? AND s.id <> ? AND s.nativeId = ?",
        ref.accountId,
        ref.id,
        nativeId,
      )
      .one().at ?? undefined
  );
}

/**
 * A resuming session's runner answered: it resumed (`why` "resumed"), or started fresh and why. Its
 * first answer stands; a later running move's why is about something else.
 */
function setResumed(sql: SqlStorage, ref: Session.Ref, why: string): void {
  const fresh = why.startsWith("fresh: ");
  const answered =
    sql
      .exec(
        "UPDATE Session SET resumed = ?, freshWhy = ? WHERE accountId = ? AND id = ? " +
          "AND resumes IS NOT NULL AND resumed IS NULL RETURNING id",
        why === "resumed" ? 1 : 0,
        why === "resumed" ? null : fresh ? why.slice(7) : why,
        ref.accountId,
        ref.id,
      )
      .toArray().length > 0;
  // A conversation of its own, after all: it holds nothing of the one it was to resume.
  if (answered && fresh)
    sql.exec(
      "DELETE FROM SessionFrom WHERE accountId = ? AND session = ?",
      ref.accountId,
      ref.id,
    );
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

/** Something woke it: `by` at `now` ("Woken by …"), or null, no one's act, with what they wrote, if it was that. True when the live session took it. */
function markWoken(
  sql: SqlStorage,
  ref: Session.Ref,
  by: number | null,
  now: number,
  from: Inbound.WakeFrom | null = null,
): boolean {
  return (
    sql
      .exec(
        "UPDATE Session SET wokenBy = ?, wokenAt = ?, wokenFrom = ? WHERE accountId = ? AND id = ? " +
          "AND state IN " +
          LIVE +
          " RETURNING id",
        by,
        now,
        from === null ? null : JSON.stringify(from),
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
      "UPDATE Session SET state = ?, since = ?, endedBy = NULL, stoppingAt = NULL WHERE accountId = ? AND id = ? " +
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
  /**
   * What the agent that started it may start agents on (its grant's `models` and `effort`), for what
   * the start is filled in with; undefined where nothing limits it, as for a person's start.
   */
  readonly limit?: Session.ModelLimit | undefined;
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
  readonly limitModels: string | null;
  readonly limitEffort: string | null;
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
        "limitModels, limitEffort, askedAt, giveUpAt " +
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
    limit:
      row.limitModels === null && row.limitEffort === null
        ? undefined
        : {
            models:
              row.limitModels === null
                ? null
                : (JSON.parse(row.limitModels) as string[]),
            effort: row.limitEffort,
          },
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
      "job, recastAt, recastWas, limitModels, limitEffort, askedAt, giveUpAt) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (accountId, session) DO UPDATE SET byId = excluded.byId, byLogin = excluded.byLogin, " +
      "byOwner = excluded.byOwner, " +
      "role = excluded.role, program = excluded.program, job = excluded.job, " +
      "recastAt = excluded.recastAt, recastWas = excluded.recastWas, " +
      "limitModels = excluded.limitModels, limitEffort = excluded.limitEffort, askedAt = excluded.askedAt, " +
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
    p.limit?.models === null || p.limit?.models === undefined
      ? null
      : JSON.stringify(p.limit.models),
    p.limit?.effort ?? null,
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

/** The model and effort chosen for the agent (migrations/session/0013), each null when nobody chose. */
function selectModelChoice(sql: SqlStorage, accountId: number): ModelChoice {
  return (
    sql
      .exec<{ model: string | null; effort: string | null }>(
        "SELECT model, effort FROM ModelChoice WHERE accountId = ?",
        accountId,
      )
      .toArray()[0] ?? { model: null, effort: null }
  );
}

/** Keep what was chosen for the agent, by whom and when. */
function setModelChoice(
  sql: SqlStorage,
  accountId: number,
  choice: ModelChoice,
  by: number,
  now: number,
): void {
  sql.exec(
    "INSERT INTO ModelChoice (accountId, model, effort, setBy, setAt) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (accountId) DO UPDATE SET model = excluded.model, effort = excluded.effort, " +
      "setBy = excluded.setBy, setAt = excluded.setAt",
    accountId,
    choice.model,
    choice.effort,
    by,
    now,
  );
}

/** Fill in what a starting session still has neither from a choice nor from a nearer source. */
function fillRunsOn(
  sql: SqlStorage,
  ref: Session.Ref,
  runs: ModelChoice,
  from: RunsOnFrom,
): void {
  sql.exec(
    "UPDATE Session SET " +
      "modelFrom = CASE WHEN model IS NULL AND ?1 IS NOT NULL THEN ?3 ELSE modelFrom END, " +
      "effortFrom = CASE WHEN effort IS NULL AND ?2 IS NOT NULL THEN ?3 ELSE effortFrom END, " +
      "model = coalesce(model, ?1), effort = coalesce(effort, ?2) " +
      "WHERE accountId = ?4 AND id = ?5 AND state = 'starting'",
    runs.model,
    runs.effort,
    from,
    ref.accountId,
    ref.id,
  );
}

/** What the agent's newest session that says so runs, or ran, on; undefined when none does. */
function selectRunsOn(sql: SqlStorage, accountId: number): RunsOn | undefined {
  return sql
    .exec<RunsOn & Record<string, string>>(
      "SELECT model, effort FROM Session WHERE accountId = ? AND model IS NOT NULL " +
        "AND effort IS NOT NULL ORDER BY startedAt DESC, id DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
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

/** Note what a session's newest answer ran on: whether that's new to it. */
function setRan(sql: SqlStorage, ref: Session.Ref, ran: RanOn): boolean {
  return (
    sql.exec(
      "UPDATE Session SET ranModel = ?, ranEffort = ? WHERE accountId = ? AND id = ? " +
        "AND (ranModel IS NOT ? OR ranEffort IS NOT ?)",
      ran.model,
      ran.effort,
      ref.accountId,
      ref.id,
      ran.model,
      ran.effort,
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
  sql.exec(
    "DELETE FROM SessionFrom WHERE accountId = ? AND session = ?",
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
  sql.exec(
    "DELETE FROM SessionFrom WHERE accountId = ? AND session IN (SELECT value FROM json_each(?))",
    accountId,
    JSON.stringify(ids),
  );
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
        ") VALUES (?, 'none', NULL, NULL, 0, NULL, 0, 0, NULL, NULL) ON CONFLICT (accountId) DO NOTHING " +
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

/** What its home is told stopped it (JSON), or null. */
function setStopped(
  sql: SqlStorage,
  accountId: number,
  stopped: string | null,
): void {
  sql
    .exec(
      "UPDATE SessionState SET stopped = ? WHERE accountId = ? RETURNING accountId",
      stopped,
      accountId,
    )
    .toArray();
}

/** Since when a spent budget keeps it from waking for what waits for it; null: nothing does. */
function setHeld(
  sql: SqlStorage,
  accountId: number,
  heldAt: number | null,
): void {
  ensureState(sql, accountId);
  sql
    .exec(
      "UPDATE SessionState SET heldAt = ? WHERE accountId = ? RETURNING accountId",
      heldAt,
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

export type {
  SessionGoalSet as GoalSet,
  SessionGuideSet as GuideSet,
  SessionMove as Move,
  SessionPruned as Pruned,
};
export type { SessionPrepare as Prepare };

// ---- The agent's machine (program#394, GitHub's Codespaces REST)

/** SessionState's machine columns, and what its home was last told of them. */
type MachineRow = {
  readonly machineSize: string | null;
  readonly machineState: string | null;
  readonly machineSince: number | null;
  readonly machineIdleMinutes: number | null;
  readonly machineRepoId: number | null;
  readonly machineTold: string | null;
};

function machineOfRow(row: MachineRow | undefined): Session.Machine {
  return {
    size: isAgentSize(row?.machineSize) ? row.machineSize : null,
    state: isMachineState(row?.machineState) ? row.machineState : null,
    since: row?.machineSince ?? null,
    idleMinutes: row?.machineIdleMinutes ?? null,
    repoId: row?.machineRepoId ?? null,
  };
}

/**
 * At the agent: its machine as kept, and as its home was last told it (JSON; null: never told). Undefined
 * while it has no SessionState row. One read.
 */
function selectMachineTold(
  sql: SqlStorage,
  accountId: number,
):
  | { readonly machine: Session.Machine; readonly told: string | null }
  | undefined {
  const row = sql
    .exec<MachineRow>(
      "SELECT machineSize, machineState, machineSince, machineIdleMinutes, machineRepoId, machineTold " +
        "FROM SessionState WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { machine: machineOfRow(row), told: row.machineTold };
}

/** At the agent: its container's size as its last start left it, and its state as last told. */
function selectMachine(sql: SqlStorage, accountId: number): Session.Machine {
  return selectMachineTold(sql, accountId)?.machine ?? machineOfRow(undefined);
}

/** At the agent: the repository its machine's last start was for (null: a goal in words). True when it changed. */
function setMachineRepo(
  sql: SqlStorage,
  accountId: number,
  repoId: number | null,
): boolean {
  ensureState(sql, accountId);
  return (
    sql
      .exec(
        "UPDATE SessionState SET machineRepoId = ? WHERE accountId = ? AND machineRepoId IS NOT ? " +
          "RETURNING accountId",
        repoId,
        accountId,
        repoId,
      )
      .toArray().length > 0
  );
}

/**
 * At the agent: its machine as its home was last told it is `told` (JSON); true when that's news, and
 * it's written. Its home hears each change once.
 */
function setMachineTold(
  sql: SqlStorage,
  accountId: number,
  told: string,
): boolean {
  ensureState(sql, accountId);
  return (
    sql
      .exec(
        "UPDATE SessionState SET machineTold = ? WHERE accountId = ? AND machineTold IS NOT ? " +
          "RETURNING accountId",
        told,
        accountId,
        told,
      )
      .toArray().length > 0
  );
}

/** At the agent: a start left it a machine of `size`, or none (null: a start on a computer). True when it changed. */
function setMachineSize(
  sql: SqlStorage,
  accountId: number,
  size: AgentSize | null,
): boolean {
  ensureState(sql, accountId);
  return (
    sql
      .exec(
        "UPDATE SessionState SET machineSize = ? WHERE accountId = ? AND machineSize IS NOT ? " +
          "RETURNING accountId",
        size,
        accountId,
        size,
      )
      .toArray().length > 0
  );
}

/**
 * At the agent: its machine's state as of `since`, and what its home is told of it (`told`, JSON), in one
 * write of the row the caller has read (selectMachineTold).
 */
function setMachineState(
  sql: SqlStorage,
  accountId: number,
  state: MachineState,
  since: number,
  idleMinutes: number | null,
  told: string,
): void {
  sql
    .exec(
      "UPDATE SessionState SET machineState = ?, machineSince = ?, machineIdleMinutes = ?, machineTold = ? " +
        "WHERE accountId = ? RETURNING accountId",
      state,
      since,
      idleMinutes,
      told,
      accountId,
    )
    .toArray();
}

export {
  selectLastMetered,
  setActivity,
  fillRunsOn,
  selectModelChoice,
  selectRunsOn,
  setModelChoice,
  setRan,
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
  causesMigrations,
  fromMigrations,
  beganBy,
  selectFrom,
  selectNativeFrom,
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
  logUnheard,
  markUnheard,
  moveSession as move,
  noteHeard,
  pruneSessions as prune,
  deleteUnstarted,
  revertSession as revert,
  selectLastEnded,
  selectNewest,
  selectStoppedAt,
  selectNewestOnRunner,
  selectLastGoal,
  selectLastRan,
  selectLive,
  selectOpen,
  selectSession as select,
  selectState,
  setGoal,
  setResumed,
  setHeld,
  setStopped,
  setWakeRefused,
  markMomentTold,
  setWaitsUntil,
  upsertGuide,
  writeCompact,
  selectMachine,
  selectMachineTold,
  setMachineRepo,
  setMachineSize,
  setMachineTold,
  setMachineState,
};
