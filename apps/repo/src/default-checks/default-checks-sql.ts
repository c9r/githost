// The default-checks aspect's tables: one row for the branch, and the issues that name its failure.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/default-checks/0001-default-checks.sql";
import { ZERO_OID } from "../refs/refs.ts";
import type * as DefaultChecks from "./default-checks.ts";

const migrations: readonly Migration[] = [
  {
    aspect: "default-checks",
    version: 1,
    name: "default-checks",
    sql: migration0001,
  },
];

interface Row {
  readonly branch: string;
  /** Newest first. */
  readonly tips: readonly string[];
  readonly decided: string | null;
  readonly newer: "checking" | "unchecked" | null;
  readonly state: DefaultChecks.Val["state"];
  readonly since: number | null;
  readonly commit: string | null;
  readonly check: DefaultChecks.Check | null;
  /** The one that turned it first. */
  readonly failed: readonly string[];
  /** The value the Tenant was last sent, as JSON. */
  readonly sent: string | null;
}

type Stored = {
  readonly branch: string;
  readonly tips: string;
  readonly decided: string | null;
  readonly newer: Row["newer"];
  readonly state: Row["state"];
  readonly since: number | null;
  readonly commitOid: string | null;
  readonly checkName: string | null;
  readonly checkUrl: string | null;
  readonly checkRun: number | null;
  readonly failed: string;
  readonly sent: string | null;
};

/** The most links kept: the newest ones. */
const MAX_LINKS = 50;

/** A JSON column holding a list of strings (written by this module). */
function strings(json: string): string[] {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

function select(sql: SqlStorage): Row | undefined {
  const r = sql
    .exec<Stored>(
      "SELECT branch, tips, decided, newer, state, since, commit_oid AS commitOid, check_name AS checkName, " +
        "check_url AS checkUrl, check_run AS checkRun, failed, sent FROM default_checks WHERE one = 1",
    )
    .toArray()[0];
  if (r === undefined) return undefined;
  return {
    branch: r.branch,
    tips: strings(r.tips),
    decided: r.decided,
    newer: r.newer,
    state: r.state,
    since: r.since,
    commit: r.commitOid,
    check:
      r.checkName === null
        ? null
        : { name: r.checkName, url: r.checkUrl, run: r.checkRun },
    failed: strings(r.failed),
    sent: r.sent,
  };
}

function put(sql: SqlStorage, row: Row): void {
  sql.exec(
    "INSERT OR REPLACE INTO default_checks (one, branch, tips, decided, newer, state, since, commit_oid, " +
      "check_name, check_url, check_run, failed, sent) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    row.branch,
    JSON.stringify(row.tips),
    row.decided,
    row.newer,
    row.state,
    row.since,
    row.commit,
    row.check?.name ?? null,
    row.check?.url ?? null,
    row.check?.run ?? null,
    JSON.stringify(row.failed),
    row.sent,
  );
}

/** The value the Tenant was last sent, as JSON; null before the first. */
function selectSent(sql: SqlStorage): string | null {
  return (
    sql
      .exec<{
        readonly sent: string | null;
      }>("SELECT sent FROM default_checks WHERE one = 1")
      .toArray()[0]?.sent ?? null
  );
}

// ---- what a commit's checks say ----

/** Whether a check or a status at `code` hasn't finished: a probe of each rank index. */
function running(sql: SqlStorage, code: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM ci_check_latest WHERE head_oid = ?1 AND rank = 1 " +
          "UNION ALL SELECT 1 FROM ci_status_latest WHERE oid = ?1 AND rank = 1 LIMIT 1",
        code,
      )
      .toArray().length > 0
  );
}

type Failure = {
  readonly name: string;
  readonly url: string | null;
  readonly run: number | null;
  /** When it finished. */
  readonly at: number | null;
};

/**
 * What failed at `code`, at most one: `name` itself when it's among them, else the first by name.
 * Seeks of the rank indexes, so a commit with many failures costs what one with a single failure does
 * (named, because SQLite would otherwise walk the primary key past every check that passed).
 * A cancelled check isn't one: it ranks with the failing for the merge gate, and says nothing about
 * the code.
 */
function failing(
  sql: SqlStorage,
  code: string,
  name: string | null,
): Failure | undefined {
  const first = (where: string, ...bindings: string[]): Failure | undefined =>
    sql
      .exec<Failure>(
        "SELECT name, url, run, at FROM (SELECT * FROM (" +
          "SELECT l.name AS name, c.details_url AS url, c.run_id AS run, c.completed_at AS at FROM ci_check_latest l INDEXED BY ci_check_latest_rank " +
          "CROSS JOIN ci_checks c ON c.check_id = l.check_id " +
          `WHERE l.head_oid = ?1 AND l.rank = 0 ${where.replace("$", "l.name")} AND COALESCE(c.conclusion, '') <> 'cancelled' ` +
          "ORDER BY l.name LIMIT 1) UNION ALL SELECT * FROM (" +
          "SELECT l.context AS name, s.target_url AS url, NULL AS run, s.created_at AS at FROM ci_status_latest l INDEXED BY ci_status_latest_rank " +
          "CROSS JOIN ci_statuses s ON s.status_id = l.status_id " +
          `WHERE l.oid = ?1 AND l.rank = 0 ${where.replace("$", "l.context")} ORDER BY l.context LIMIT 1)) ` +
          "ORDER BY name LIMIT 1",
        ...bindings,
      )
      .toArray()[0];
  return (
    (name === null ? undefined : first("AND $ = ?2", code, name)) ??
    first("", code)
  );
}

/** Whether anything passed at `code`, and whether a check there was cancelled. */
function finished(
  sql: SqlStorage,
  code: string,
): { readonly passed: boolean; readonly cancelled: boolean } {
  const r = sql
    .exec<{ readonly passed: number; readonly cancelled: number }>(
      "SELECT EXISTS (SELECT 1 FROM ci_check_latest l INDEXED BY ci_check_latest_rank " +
        "CROSS JOIN ci_checks c ON c.check_id = l.check_id " +
        "WHERE l.head_oid = ?1 AND l.rank = 2 AND c.conclusion = 'success') " +
        "OR EXISTS (SELECT 1 FROM ci_status_latest WHERE oid = ?1 AND rank = 2) AS passed, " +
        "EXISTS (SELECT 1 FROM ci_check_latest WHERE head_oid = ?1 AND rank = 0) AS cancelled",
      code,
    )
    .one();
  return { passed: r.passed !== 0, cancelled: r.cancelled !== 0 };
}

/** When the last of the checks and statuses at `code` finished: all of them, for a branch's first answer only. */
function passedAt(sql: SqlStorage, code: string): number | null {
  return sql
    .exec<{ readonly at: number | null }>(
      "SELECT MAX(at) AS at FROM (" +
        "SELECT c.completed_at AS at FROM ci_check_latest l JOIN ci_checks c ON c.check_id = l.check_id WHERE l.head_oid = ?1 " +
        "UNION ALL SELECT s.created_at AS at FROM ci_status_latest l JOIN ci_statuses s ON s.status_id = l.status_id WHERE l.oid = ?1)",
      code,
    )
    .one().at;
}

/** The commits `ref` last pointed at, newest first: a seek of ref_log_ref. */
function selectTips(sql: SqlStorage, ref: string, limit: number): string[] {
  return sql
    .exec<{ readonly oid: string }>(
      "SELECT new AS oid FROM ref_log WHERE ref = ? ORDER BY seq DESC LIMIT ?",
      ref,
      limit,
    )
    .toArray()
    .map((r) => r.oid)
    .filter((oid) => oid !== ZERO_OID);
}

// ---- who's on it ----

/** Issue or pull request `number` named the failure at `at`; the oldest past MAX_LINKS go. */
function putLink(sql: SqlStorage, number: number, at: number): void {
  sql.exec(
    "INSERT OR REPLACE INTO default_checks_links (number, at) VALUES (?, ?)",
    number,
    at,
  );
  sql.exec(
    "DELETE FROM default_checks_links WHERE number IN " +
      "(SELECT number FROM default_checks_links ORDER BY at DESC, number DESC LIMIT -1 OFFSET ?)",
    MAX_LINKS,
  );
}

function hasLink(sql: SqlStorage, number: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM default_checks_links WHERE number = ?", number)
      .toArray().length > 0
  );
}

function clearLinks(sql: SqlStorage): void {
  sql.exec("DELETE FROM default_checks_links");
}

/**
 * The newest link still open, of those since the branch turned (`since`; older ones are another
 * failing stretch's): default_checks_links_at from its newest end, up to the first that is.
 */
function selectOn(sql: SqlStorage, since: number): DefaultChecks.On | null {
  const r = sql
    .exec<{
      readonly number: number;
      readonly title: string;
      readonly isPull: number;
    }>(
      "SELECT i.number AS number, i.title AS title, i.is_pull AS isPull FROM default_checks_links l " +
        "CROSS JOIN issues i ON i.number = l.number WHERE l.at >= ? AND i.state = 'open' ORDER BY l.at DESC, l.number DESC LIMIT 1",
      since,
    )
    .toArray()[0];
  return r === undefined
    ? null
    : { number: r.number, title: r.title, isPull: r.isPull !== 0 };
}

/** The commit workflow run `runId` ran on. */
function selectRunHead(sql: SqlStorage, runId: number): string | undefined {
  return sql
    .exec<{
      readonly oid: string;
    }>("SELECT head_oid AS oid FROM ci_runs WHERE run_id = ?", runId)
    .toArray()[0]?.oid;
}

export {
  clearLinks,
  failing,
  finished,
  hasLink,
  migrations,
  passedAt,
  put,
  putLink,
  running,
  select,
  selectOn,
  selectRunHead,
  selectSent,
  selectTips,
};
export type { Row };
