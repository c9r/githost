// What the default branch's workflows listen for besides pushes and pulls, and their schedules
// (migrations/ci/0022-default-events.sql). Only this module writes them.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Repo from "../repo/repo.ts";
import type { Schedule } from "./ci-cron.ts";
import type { DefaultBranchEvent } from "./ci-triggers.ts";

const DAY_MS = 24 * 3600_000;

interface State {
  /** The commit the listeners and schedules were read at. */
  readonly learned: string | null;
  readonly movedBy: number | null;
  readonly movedByOwner: number | null;
  readonly inherited: number;
  readonly activeAt: number | null;
  readonly armed: number | null;
}

function state(sql: SqlStorage): State {
  return sql
    .exec<{
      learned: string | null;
      movedBy: number | null;
      movedByOwner: number | null;
      inherited: number;
      activeAt: number | null;
      armed: number | null;
    }>(
      "SELECT learned, moved_by AS movedBy, moved_by_owner AS movedByOwner, inherited, " +
        "active_at AS activeAt, armed FROM ci_default_state WHERE id = 1",
    )
    .one();
}

/** Who last moved the default branch; null for a job, or no one. */
function setMovedBy(sql: SqlStorage, by: Repo.Actor | null): void {
  sql.exec(
    "UPDATE ci_default_state SET moved_by = ?, moved_by_owner = ? WHERE id = 1",
    by?.accountId ?? null,
    by?.ownerId ?? null,
  );
}

function setInherited(sql: SqlStorage): void {
  sql.exec("UPDATE ci_default_state SET inherited = 1 WHERE id = 1");
}

function setLearned(sql: SqlStorage, commit: string): void {
  sql.exec(
    "UPDATE ci_default_state SET learned = ?, inherited = 0 WHERE id = 1",
    commit,
  );
}

/** Nothing is listened for, and nothing known: another default branch, or none. */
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
  readonly actor: Repo.Actor;
  readonly nextAt: number | null;
}

type ScheduleRow = {
  readonly path: string;
  readonly cron: string;
  readonly timezone: string;
  readonly actorId: number;
  readonly actorOwnerId: number | null;
  readonly nextAt: number | null;
};

const COLUMNS =
  "path, cron, timezone, actor_id AS actorId, actor_owner_id AS actorOwnerId, next_at AS nextAt";

const fromRow = (r: ScheduleRow): ScheduleVal => ({
  path: r.path,
  cron: r.cron,
  timezone: r.timezone === "" ? null : r.timezone,
  actor: { accountId: r.actorId, ownerId: r.actorOwnerId },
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
    "INSERT INTO ci_schedules (path, cron, timezone, actor_id, actor_owner_id, next_at) VALUES (?, ?, ?, ?, ?, ?)",
    s.path,
    s.cron,
    s.timezone ?? "",
    s.actor.accountId,
    s.actor.ownerId,
    s.nextAt,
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

export type { ScheduleVal, State };
export {
  clearListeners,
  deleteSchedule,
  due,
  forget,
  insertListener,
  insertSchedule,
  listening,
  markActive,
  nextDue,
  schedules,
  schedulesOf,
  setArmed,
  setInherited,
  setLearned,
  setMovedBy,
  setNext,
  state,
};
