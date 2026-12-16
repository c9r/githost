// Provenance's rows (docs/api/provenance.md): who first brought each commit in, for whom, and the
// session stored with it, in commit_pushes (refs migrations 0001 and 0005). Written in the
// transaction of the push or merge that brought the commits, so a commit's record and the ref
// that names it land together.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Refs from "../refs/refs.ts";
import type { Role } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Provenance from "./provenance.ts";

/** How a commit's stored session came: a push option, the API, or a merge that rewrote it. */
type Via = "push" | "api" | "rebase" | "squash";

/**
 * The ref that carried each commit in: one ref for all of a write's commits, or the ref of each,
 * by oid (a commit it doesn't name has none). Null: none known.
 */
type Carried = string | ReadonlyMap<string, string> | null;

const refOf = (carried: Carried, oid: string): string | null =>
  carried === null || typeof carried === "string"
    ? carried
    : (carried.get(oid) ?? null);

/**
 * Attribute `oids` to the write that brought them in (its ref log row `seq`) and the ref that
 * carried each (`carried`). The first one keeps
 * a commit (pushed_by); a session is write-once, set by the first write that carried one, and lands
 * only on a commit this write records first or that its own pusher (the same account) recorded:
 * a pack can carry commits githost already has, and another writer can't attach "why" to someone
 * else's commit. One statement a commit.
 */
function recordCommits(
  sql: SqlStorage,
  oids: readonly string[],
  write: Refs.Write,
  seq: number,
  at: number,
  via: Via = "push",
  carried: Carried = null,
): void {
  const act = ActsSql.put(sql, write.act);
  const by = Acts.actorOf(write.act);
  for (const oid of new Set(oids))
    sql.exec(
      "INSERT INTO commit_pushes (oid, agent_id, login, seq, at, kind, owner_id, chain, session, session_via, ref, written_as, hook, role, stands_for, stands_since) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (oid) DO UPDATE SET session = excluded.session, session_via = excluded.session_via " +
        "WHERE commit_pushes.session IS NULL AND excluded.session IS NOT NULL " +
        "AND commit_pushes.agent_id IS NOT NULL AND commit_pushes.agent_id = excluded.agent_id",
      oid,
      by?.accountId ?? null,
      by?.ownerId ?? null,
      act,
      seq,
      at,
      write.session,
      write.session === null ? null : via,
      refOf(carried, oid),
      write.as ?? null,
      write.hook ?? null,
      write.role ?? null,
      write.standsFor?.oid ?? null,
      write.standsFor?.since ?? null,
    );
}

/**
 * SQL for the commit `oid` (a column or a parameter) stands for, or itself: where a check or an
 * approval at it counts. One seek of commit_pushes' primary key.
 */
const codeSql = (oid: string): string =>
  `COALESCE((SELECT stands_for FROM commit_pushes WHERE oid = ${oid}), ${oid})`;

/** The code commit under `oid` and how many issue commits are between; null when `oid` is one itself. */
function standsFor(sql: SqlStorage, oid: string): Refs.StandsFor | null {
  const row = sql
    .exec<{ oid: string | null; since: number | null }>(
      "SELECT stands_for AS oid, stands_since AS since FROM commit_pushes WHERE oid = ?",
      oid,
    )
    .toArray()[0];
  return row === undefined || row.oid === null
    ? null
    : { oid: row.oid, since: row.since ?? 1 };
}

/** The commit `oid` stands for, or itself (codeSql). */
const codeOf = (sql: SqlStorage, oid: string): string =>
  standsFor(sql, oid)?.oid ?? oid;

/** Whether `a` and `b` hold the same code: one commit, or only issue commits apart. */
const sameCode = (sql: SqlStorage, a: string, b: string): boolean =>
  a === b || codeOf(sql, a) === codeOf(sql, b);

/**
 * A server rewrite (a rebase merge): each new commit is the merger's, carries its original's stored
 * session (via "rebase") and names the original as `origin`. First record kept, as a push's. Bounded
 * by the engine's rebase limit: the pairs are the commits one merge wrote.
 */
function recordRewrites(
  sql: SqlStorage,
  pairs: readonly (readonly [string, string])[],
  write: Refs.Write,
  seq: number,
  at: number,
  ref: string | null = null,
): void {
  const act = ActsSql.put(sql, write.act);
  const by = Acts.actorOf(write.act);
  const sessions = selectCommitPushes(
    sql,
    pairs.map(([old]) => old),
  );
  for (const [old, neu] of pairs) {
    const session = sessions.get(old)?.session ?? null;
    sql.exec(
      "INSERT OR IGNORE INTO commit_pushes (oid, agent_id, owner_id, act, seq, at, session, session_via, origin, ref) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      neu,
      by?.accountId ?? null,
      by?.ownerId ?? null,
      act,
      seq,
      at,
      session,
      session === null ? null : "rebase",
      old,
      ref,
    );
  }
}

/** A commit's provenance row, as stored. */
interface CommitPush {
  readonly oid: string;
  readonly agentId: Repo.AccountId | null;
  readonly ownerId: Repo.AccountId | null;
  /** The act that brought it in: a rewrite's is the merge's, and its original's says who wrote it. */
  readonly act: Acts.Val;
  readonly session: string | null;
  readonly sessionVia: Via | null;
  readonly origin: string | null;
  /** The ref that carried it in (refs/heads/main), or null when that isn't known. */
  readonly ref: string | null;
  /** An issue or a comment githost wrote (Refs.Write.as); null for a push. */
  readonly as: "issue" | null;
  /** The `pushed` hook that made it, by name. */
  readonly hook: string | null;
  /** The writer's role, only where githost committed for someone who can't push: null is a pusher's. */
  readonly role: Role | null;
  readonly at: number;
  readonly seq: number;
}

type CommitPushRow = {
  readonly oid: string;
  readonly agentId: number | null;
  readonly ownerId: number | null;
  readonly act: number;
  readonly session: string | null;
  readonly sessionVia: Via | null;
  readonly origin: string | null;
  readonly ref: string | null;
  readonly as: "issue" | null;
  readonly hook: string | null;
  readonly role: Role | null;
  readonly at: number;
  readonly seq: number;
};

function fromRow(r: CommitPushRow): CommitPush {
  const chain: unknown = r.chain === null ? [] : JSON.parse(r.chain);
  return {
    ...r,
    chain: Array.isArray(chain)
      ? chain.filter((x): x is number => typeof x === "number")
      : [],
  };
}

/** The rows of `oids` that have one (at most MAX_JOIN asked at once), by oid. */
function selectCommitPushes(
  sql: SqlStorage,
  oids: readonly string[],
): Map<string, CommitPush> {
  if (oids.length === 0) return new Map();
  return new Map(
    sql
      .exec<CommitPushRow>(
        "SELECT oid, agent_id AS agentId, login, kind, owner_id AS ownerId, chain, session, " +
          'session_via AS sessionVia, origin, ref, written_as AS "as", hook, role, at, seq FROM commit_pushes ' +
          "WHERE oid IN (SELECT value FROM json_each(?))",
        JSON.stringify([...new Set(oids)]),
      )
      .toArray()
      .map((r) => [r.oid, fromRow(r)]),
  );
  return new Map(rows.map((r) => [r.oid, fromRow(r, acts)]));
}

/**
 * Attach `session` to `oids` by API, all or nothing: each must have a recorded push and no session
 * yet, and the caller must be its pusher, that pusher's owner (by id), or a repository admin.
 */
function attachSessions(
  sql: SqlStorage,
  who: { readonly id: Repo.AccountId | null; readonly admin: boolean },
  oids: readonly string[],
  session: string,
): Provenance.AttachAnswer {
  const rows = selectCommitPushes(sql, oids);
  const unknown = oids.filter((o) => !rows.has(o));
  if (unknown.length > 0)
    return {
      ok: false,
      status: 422,
      type: "validation",
      message: "no recorded push for these commits",
      commits: unknown,
    };
  const mine = (r: CommitPush): boolean =>
    who.admin ||
    (who.id !== null && (r.agentId === who.id || r.ownerId === who.id));
  const forbidden = oids.filter((o) => {
    const r = rows.get(o);
    return r !== undefined && !mine(r);
  });
  if (forbidden.length > 0)
    return {
      ok: false,
      status: 403,
      type: "forbidden",
      message:
        "only the commit's pusher, its owner or a repository admin may attach a session",
      commits: forbidden,
    };
  const taken = oids.filter((o) => (rows.get(o)?.session ?? null) !== null);
  if (taken.length > 0)
    return {
      ok: false,
      status: 422,
      type: "validation",
      message: "these commits already have a session (sessions are write-once)",
      commits: taken,
    };
  for (const oid of oids)
    sql.exec(
      "UPDATE commit_pushes SET session = ?, session_via = 'api' WHERE oid = ? AND session IS NULL",
      session,
      oid,
    );
  return { ok: true, session, via: "api", commits: oids };
}

export type { Carried, CommitPush, Via };
/** Sessions a pull request keeps, the newest (the gateway's MAX_PULL_SESSIONS); its count, all. */
const MAX_PULL_SESSIONS = 20;

/**
 * Provenance for open pull requests: each of `pulls` gains `urls` (a push's session option and its
 * pack's trailers, or a session attached by API) as `agentId`'s, each URL once. A pull keeps its
 * newest MAX_PULL_SESSIONS, the oldest dropped, and pull_session_counts the total it was given, so
 * a read says how many it no longer lists (a URL dropped and given again counts twice).
 */
function addPullSessions(
  sql: SqlStorage,
  pulls: readonly number[],
  urls: readonly string[],
  agentId: Repo.AccountId,
  at: number,
): void {
  if (urls.length === 0) return;
  for (const number of pulls) {
    let added = 0;
    for (const url of new Set(urls))
      added += sql
        .exec(
          "INSERT OR IGNORE INTO pull_sessions (number, session_id, agent_id, attached_at) VALUES (?, ?, ?, ?) RETURNING number",
          number,
          url,
          agentId,
          at,
        )
        .toArray().length;
    if (added === 0) continue;
    sql.exec(
      "INSERT INTO pull_session_counts (number, total) VALUES (?, ?) " +
        "ON CONFLICT (number) DO UPDATE SET total = total + excluded.total",
      number,
      added,
    );
    sql.exec(
      "DELETE FROM pull_sessions WHERE number = ? AND session_id NOT IN " +
        "(SELECT session_id FROM pull_sessions WHERE number = ? ORDER BY attached_at DESC, session_id DESC LIMIT ?)",
      number,
      number,
      MAX_PULL_SESSIONS,
    );
  }
}

/** How many sessions pull `number` has been given, all told (it lists the newest MAX_PULL_SESSIONS). */
function pullSessionsTotal(sql: SqlStorage, number: number): number {
  return (
    sql
      .exec<{ total: number }>(
        "SELECT total FROM pull_session_counts WHERE number = ?",
        number,
      )
      .toArray()[0]?.total ?? 0
  );
}

/** Open pulls one attach's page adds its session to: the rest go in the next page (provenance-actor.ts). */
const ATTACH_PULLS_PAGE = 100;

/**
 * The open pull requests whose head (in this repository) is one of `oids`, by number after
 * `after`, at most ATTACH_PULLS_PAGE: an attach's, a page at a time, since a commit may head pulls
 * on any number of branches.
 */
function selectOpenPullsAt(
  sql: SqlStorage,
  repoId: number,
  oids: readonly string[],
  after: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT p.number FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.head_repo_id = ? AND p.head_oid IN (SELECT value FROM json_each(?)) AND i.state = 'open' " +
        "AND p.number > ? ORDER BY p.number LIMIT ?",
      repoId,
      JSON.stringify(oids),
      after,
      ATTACH_PULLS_PAGE,
    )
    .toArray()
    .map((r) => r.number);
}

export {
  codeSql,
  codeOf,
  sameCode,
  standsFor,
  MAX_PULL_SESSIONS,
  ATTACH_PULLS_PAGE,
  addPullSessions,
  pullSessionsTotal,
  selectOpenPullsAt,
  attachSessions,
  recordCommits,
  recordRewrites,
  selectCommitPushes,
};
