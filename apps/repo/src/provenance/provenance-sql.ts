// Provenance's rows (docs/api/provenance.md): who first brought each commit in, for whom, and the
// session stored with it, in commit_pushes (refs migrations 0001 and 0004). Written in the
// transaction of the push or merge that brought the commits, so a commit's record and the ref
// that names it land together.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Refs from "../refs/refs.ts";
import type * as Repo from "../repo/repo.ts";

/** How a commit's stored session came: a push option, the API, or a merge that rewrote it. */
type Via = "push" | "api" | "rebase" | "squash";

/**
 * Attribute `oids` to the write that brought them in (its ref log row `seq`). The first one keeps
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
): void {
  const act = ActsSql.put(sql, write.act);
  const by = Acts.actorOf(write.act);
  for (const oid of new Set(oids))
    sql.exec(
      "INSERT INTO commit_pushes (oid, agent_id, login, seq, at, kind, owner_id, chain, session, session_via) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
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
    );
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
          "session_via AS sessionVia, origin, at, seq FROM commit_pushes " +
          "WHERE oid IN (SELECT value FROM json_each(?))",
        JSON.stringify([...new Set(oids)]),
      )
      .toArray()
      .map((r) => [r.oid, fromRow(r)]),
  );
  return new Map(rows.map((r) => [r.oid, fromRow(r, acts)]));
}

/** What an attach answers: done, or refused with the commits at fault. */
type AttachResult =
  | { readonly ok: true; readonly commits: readonly string[] }
  | {
      readonly ok: false;
      readonly status: 403 | 422;
      readonly type: "forbidden" | "validation";
      readonly message: string;
      readonly commits: readonly string[];
    };

/**
 * Attach `session` to `oids` by API, all or nothing: each must have a recorded push and no session
 * yet, and the caller must be its pusher, that pusher's owner (by id), or a repository admin.
 */
function attachSessions(
  sql: SqlStorage,
  who: { readonly id: Repo.AccountId | null; readonly admin: boolean },
  oids: readonly string[],
  session: string,
): AttachResult {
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
  const taken = oids.filter((o) => rows.get(o)?.session != null);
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
  return { ok: true, commits: oids };
}

export type { AttachResult, CommitPush, Via };
export { attachSessions, recordCommits, selectCommitPushes };
