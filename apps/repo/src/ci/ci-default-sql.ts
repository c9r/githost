// What the default branch's workflows listen for besides pushes and pulls, and their schedules
// (migrations/ci/0023-default-events.sql). Only this module writes them.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import { isBuiltinBot } from "@githost/directory/read";
import type * as Repo from "../repo/repo.ts";
import type { Schedule } from "./ci-cron.ts";
import type { DefaultBranchEvent } from "./ci-triggers.ts";

const DAY_MS = 24 * 3600_000;

const ZERO_OID = "0".repeat(40);

interface State {
  /** The commit the listeners and schedules were read at. */
  readonly learned: string | null;
  /** The ref_log row that put it there; 0 before the first read. */
  readonly readTo: number;
  /** The ref_log row to read the branch as of, when it isn't read push by push. */
  readonly startTo: number | null;
  readonly inherited: number;
  readonly activeAt: number | null;
  readonly armed: number | null;
}

function state(sql: SqlStorage): State {
  return sql
    .exec<{
      learned: string | null;
      readTo: number;
      startTo: number | null;
      inherited: number;
      activeAt: number | null;
      armed: number | null;
    }>(
      "SELECT learned, read_to AS readTo, start_to AS startTo, inherited, active_at AS activeAt, armed FROM ci_default_state WHERE id = 1",
    )
    .one();
}

/** The default branch as one push, or one person's pushes in a row, left it, and not read yet. */
interface Unread {
  /** The last ref_log row it covers. */
  readonly seq: number;
  /** Null when the branch was deleted. */
  readonly commit: string | null;
  /** Whose its new schedules are; null for a job, or when nobody knows. */
  readonly by: Repo.Actor | null;
  /** Whom a required review counted `by` as, at their push; null, itself. */
  /** Its act; Acts.NOBODY where `by` is null. */
  readonly act: Acts.Id;
}

/** What to read next of `ref`, the default branch; undefined when it's all read. */
function unread(sql: SqlStorage, ref: string): Unread | undefined {
  const s = sql
    .exec<{
      readTo: number;
      startTo: number | null;
      startAct: number;
    }>(
      "SELECT read_to AS readTo, start_to AS startTo, start_act AS startAct " +
        "FROM ci_default_state WHERE id = 1",
    )
    .one();
  const at = (oid: string | undefined): string | null =>
    oid === undefined || oid === ZERO_OID ? null : oid;
  if (s.startTo !== null)
    return {
      seq: s.startTo,
      commit: at(
        sql
          .exec<{ oid: string }>(
            "SELECT new AS oid FROM ref_log WHERE ref = ? AND seq <= ? ORDER BY seq DESC LIMIT 1",
            ref,
            s.startTo,
          )
          .toArray()[0]?.oid,
      ),
      act: s.startAct,
      by: Acts.actorOf(ActsSql.select(sql, s.startAct)),
    };
  const first = sql
    .exec<{
      seq: number;
      by: number | null;
      owner: number | null;
    }>(
      "SELECT seq, agent_id AS by, agent_owner_id AS owner FROM ref_log " +
        "WHERE ref = ? AND seq > ? ORDER BY seq LIMIT 1",
      ref,
      s.readTo,
    )
    .toArray()[0];
  if (first === undefined) return undefined;
  // One author's pushes in a row are read once, at the last: whichever of them added a schedule,
  // it's theirs.
  const last = sql
    .exec<{ seq: number; oid: string; act: number }>(
      "SELECT seq, new AS oid, act FROM ref_log WHERE ref = ?1 AND seq >= ?2 AND seq < COALESCE(" +
        "(SELECT seq FROM ref_log WHERE ref = ?1 AND seq > ?2 AND agent_id IS NOT ?3 ORDER BY seq LIMIT 1), ?4) " +
        "ORDER BY seq DESC LIMIT 1",
      ref,
      first.seq,
      first.by,
      Number.MAX_SAFE_INTEGER,
    )
    .one();
  const by =
    first.by === null || isBuiltinBot(first.by)
      ? null
      : { accountId: first.by, ownerId: first.owner };
  return {
    seq: last.seq,
    commit: at(last.oid),
    act: by === null ? Acts.NOBODY : last.act,
    by,
  };
}

/** Whether `ref` has had more than `most` pushes. */
function pushedMore(sql: SqlStorage, ref: string, most: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM ref_log WHERE ref = ? LIMIT ?", ref, most + 1)
      .toArray().length > most
  );
}

/** Read the default branch next as it stands now, its new schedules `by`'s; null for nobody's. */
function setStart(sql: SqlStorage, act: Acts.Id): void {
  sql.exec(
    "UPDATE ci_default_state SET start_to = (SELECT COALESCE(MAX(seq), 0) FROM ref_log), start_act = ? WHERE id = 1",
    act,
  );
}

function setInherited(sql: SqlStorage): void {
  sql.exec("UPDATE ci_default_state SET inherited = 1 WHERE id = 1");
}

/** `u` is read. */
function setRead(sql: SqlStorage, u: Unread): void {
  sql.exec(
    "UPDATE ci_default_state SET learned = ?, read_to = ?, start_to = NULL, start_act = 0, " +
      "inherited = 0 WHERE id = 1",
    u.commit,
    u.seq,
  );
}

/** Nothing is listened for: another default branch, or none. */
function forget(sql: SqlStorage): void {
  sql.exec("DELETE FROM ci_listeners");
  sql.exec("DELETE FROM ci_schedules");
  sql.exec("UPDATE ci_default_state SET learned = NULL WHERE id = 1");
}

/** Someone did something here at `now`: written at most daily. */
function markActive(sql: SqlStorage, now: number): void {
  sql.exec(
    "UPDATE ci_default_state SET active_at = ? WHERE id = 1 AND (active_at IS NULL OR active_at < ?)",
    now,
    now - DAY_MS,
  );
}

function clearListeners(sql: SqlStorage): void {
  sql.exec("DELETE FROM ci_listeners");
}

function insertListener(
  sql: SqlStorage,
  event: DefaultBranchEvent,
  path: string,
  types: readonly string[] | null,
): void {
  sql.exec(
    "INSERT INTO ci_listeners (event, path, types) VALUES (?, ?, ?)",
    event,
    path,
    types === null ? null : JSON.stringify(types),
  );
}

/** The default branch's active workflows that ask for `event`, whatever its types. */
function askedBy(sql: SqlStorage, event: string): string[] {
  return sql
    .exec<{ path: string }>(
      "SELECT DISTINCT l.path FROM ci_listeners l JOIN ci_workflows w ON w.path = l.path " +
        "WHERE l.event = ? AND w.state = 'active' ORDER BY l.path",
      event,
    )
    .toArray()
    .map((r) => r.path);
}

/** The workflows that start on `action` of `event`, the disabled ones left out. */
function listening(
  sql: SqlStorage,
  event: string,
  action: string | null,
): string[] {
  return sql
    .exec<{ path: string }>(
      "SELECT l.path FROM ci_listeners l JOIN ci_workflows w ON w.path = l.path " +
        "WHERE l.event = ? AND w.state = 'active' " +
        "AND (l.types IS NULL OR ? IN (SELECT value FROM json_each(l.types))) ORDER BY l.path",
      event,
      action,
    )
    .toArray()
    .map((r) => r.path);
}

interface ScheduleVal extends Schedule {
  readonly path: string;
  /** Null for one nobody can answer for: it never has a next run. */
  readonly actor: Repo.Actor | null;
  /** The push that set it (Acts.NOBODY where `actor` is null): its runs are that act's. */
  readonly act: Acts.Id;
  readonly nextAt: number | null;
}

type ScheduleRow = {
  readonly path: string;
  readonly cron: string;
  readonly timezone: string;
  readonly actorId: number | null;
  readonly actorOwnerId: number | null;
  readonly act: number;
  readonly nextAt: number | null;
};

const COLUMNS =
  "path, cron, timezone, actor_id AS actorId, actor_owner_id AS actorOwnerId, " +
  "act, next_at AS nextAt";

const fromRow = (r: ScheduleRow): ScheduleVal => ({
  path: r.path,
  cron: r.cron,
  timezone: r.timezone === "" ? null : r.timezone,
  actor:
    r.actorId === null
      ? null
      : { accountId: r.actorId, ownerId: r.actorOwnerId },
  act: r.act,
  nextAt: r.nextAt,
});

function schedules(sql: SqlStorage): ScheduleVal[] {
  return sql
    .exec<ScheduleRow>("SELECT " + COLUMNS + " FROM ci_schedules")
    .toArray()
    .map(fromRow);
}

function schedulesOf(sql: SqlStorage, path: string): ScheduleVal[] {
  return sql
    .exec<ScheduleRow>(
      "SELECT " + COLUMNS + " FROM ci_schedules WHERE path = ?",
      path,
    )
    .toArray()
    .map(fromRow);
}

/** At most `limit` schedules due by `now`, the longest due first. */
function due(sql: SqlStorage, now: number, limit: number): ScheduleVal[] {
  return sql
    .exec<ScheduleRow>(
      "SELECT " +
        COLUMNS +
        " FROM ci_schedules WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at LIMIT ?",
      now,
      limit,
    )
    .toArray()
    .map(fromRow);
}

function nextDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ next: number | null }>(
      "SELECT MIN(next_at) AS next FROM ci_schedules WHERE next_at IS NOT NULL",
    )
    .one().next;
}

function insertSchedule(sql: SqlStorage, s: ScheduleVal): void {
  sql.exec(
    "INSERT INTO ci_schedules (path, cron, timezone, actor_id, actor_owner_id, next_at, act) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)",
    s.path,
    s.cron,
    s.timezone ?? "",
    s.actor?.accountId ?? null,
    s.actor?.ownerId ?? null,
    s.nextAt,
    s.act,
  );
}

type ScheduleRef = Pick<ScheduleVal, "path" | "cron" | "timezone">;

function deleteSchedule(sql: SqlStorage, s: ScheduleRef): void {
  sql.exec(
    "DELETE FROM ci_schedules WHERE path = ? AND cron = ? AND timezone = ?",
    s.path,
    s.cron,
    s.timezone ?? "",
  );
}

function setNext(sql: SqlStorage, s: ScheduleRef, nextAt: number | null): void {
  sql.exec(
    "UPDATE ci_schedules SET next_at = ? WHERE path = ? AND cron = ? AND timezone = ?",
    nextAt,
    s.path,
    s.cron,
    s.timezone ?? "",
  );
}

/** Mark the one ci/schedule as queued for `at`; null once it has run. */
function setArmed(sql: SqlStorage, at: number | null): void {
  sql.exec("UPDATE ci_default_state SET armed = ? WHERE id = 1", at);
}

export type { ScheduleVal, State, Unread };
export {
  askedBy,
  clearListeners,
  deleteSchedule,
  due,
  forget,
  insertListener,
  insertSchedule,
  listening,
  markActive,
  nextDue,
  pushedMore,
  schedules,
  schedulesOf,
  setArmed,
  setInherited,
  setNext,
  setRead,
  setStart,
  state,
  unread,
};
