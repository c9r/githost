// The cross-repository index, read from DB_INDEX (program reads.md): the Index DO writes and
// mirrors (src/events/index-do.ts, src/mirror.ts); every request reads here, one query or one
// batch each, through the request's session (src/d1.ts). Same tables and keys as the DO's, so
// the SQL is the DO's own, with every row's repository id (`rid`) taken as it is: the mirror
// carries rows as the DO's rid backfill leaves them, and one still without an id is hidden.

import { batch, query, type Query } from "../d1";
import {
  BOT_USER,
  type EventQuery,
  type OutEvent,
  rankArgs,
  rankSql,
  type Reader,
  type RepoListItem,
  type RepoSummaryRow,
} from "./index-do";

type EventRow = { seq: number; repo: string; type: string; agent: string; agent_id: number | null; kind: string; at: number; data: string };

function outEvent(r: EventRow): OutEvent {
  return { ...(JSON.parse(r.data) as Record<string, unknown>), id: r.seq, cursor: String(r.seq), at: r.at, repo: r.repo, agent: r.agent, agent_id: r.agent_id ?? null, kind: r.kind, type: r.type };
}

/**
 * Repositories `p` reads, as SQL over the repository id `col` (admins: all), set-based, one
 * indexed subquery per source, as can() takes them. `withPublic` adds every public repository
 * (the feed and the reviews index, as GitHub's public events and search do). A fine-grained
 * token's list narrows it further (`only`; managed/harden-3).
 */
function scope(p: Reader, col: string, withPublic = false): { sql: string; args: string[] } {
  const r = reach(p, col, withPublic);
  const o = only(p, col);
  return o ? { sql: `(${r.sql} AND ${o.sql})`, args: [...r.args, ...o.args] } : r;
}

/** A fine-grained token's repository list as a condition on the repository id `col`, or null for none: nothing outside it, whatever the reach (an admin's too). */
function only(p: Reader, col: string): { sql: string; args: string[] } | null {
  if (!p.repos) return null;
  return { sql: `${col} IN (SELECT id FROM repos WHERE lower(repo) IN (SELECT value FROM json_each(?)))`, args: [JSON.stringify(p.repos)] };
}

function reach(p: Reader, col: string, withPublic: boolean): { sql: string; args: string[] } {
  if (p.admin) return { sql: "1", args: [] };
  const lc = p.name.toLowerCase();
  const reach = `(${col} IN (SELECT a.rid FROM access a WHERE a.login = ? AND a.role IS NOT NULL)
    OR ${col} IN (SELECT id FROM repos WHERE owner = ?)
    OR ${col} IN (SELECT r.id FROM ${BOT_USER} JOIN repos r ON r.owner = bo.login WHERE bo.type = 'Bot' AND bo.bot_owner = ?)
    OR ${col} IN (SELECT r.id FROM org_members m JOIN repos r ON r.owner = m.org WHERE m.login = ? AND m.role IS NOT NULL
                   AND (m.role = 'admin' OR EXISTS (SELECT 1 FROM org_base b WHERE b.org = m.org AND b.base IS NOT NULL)))
    OR ${col} IN (SELECT g.rid FROM team_members tm JOIN team_grants g ON g.org = tm.org AND g.tid = tm.tid
                   WHERE tm.login = ? AND tm.present = 1 AND g.role IS NOT NULL))`;
  return {
    sql: withPublic ? `(${reach} OR ${col} IN (SELECT id FROM repos WHERE visibility = 'public'))` : reach,
    args: [p.name, lc, lc, lc, lc],
  };
}

/** `p`'s role on the repository whose id is `col` (a public repository's outsider: reader). */
function roleSql(p: Reader, col: string): { sql: string; args: string[] } {
  if (p.admin) return { sql: "'admin'", args: [] };
  return {
    sql: `(SELECT CASE ${rankSql("?", "?", true, "rr")} WHEN 3 THEN 'admin' WHEN 2 THEN 'writer' ELSE 'reader' END FROM repos rr WHERE rr.id = ${col})`,
    args: rankArgs(p.name),
  };
}

/** Rows of a handle's current repository: by its id, or by name while the index knows no id for it. */
function ofRepo(key: string, repo: string): { sql: string; args: string[] } {
  return {
    sql: `(CASE WHEN (SELECT id FROM repos WHERE repo = ?) IS NULL THEN repo = ? ELSE ${key} = (SELECT id FROM repos WHERE repo = ?) END)`,
    args: [repo, repo, repo],
  };
}

type SummaryRow = { repo: string; id: number | null; created_at: number | null; head: string | null; refs: number; updated_at: number | null; last_push: string | null; open_reviews: number };
const summary = (r: SummaryRow) => ({
  name: r.repo,
  id: r.id,
  createdAt: r.created_at ?? 0,
  defaultBranch: r.head,
  refs: r.refs ?? 0,
  openReviews: r.open_reviews ?? 0,
  updatedAt: r.updated_at,
  lastPush: r.last_push ? (JSON.parse(r.last_push) as RepoSummaryRow["lastPush"]) : null,
});

export function repoPageQuery(p: Reader, after: string, limit: number): Query<(SummaryRow & { role: string })[]> {
  const sc = scope(p, "r.id");
  const role = roleSql(p, "r.id");
  return {
    sql: `SELECT r.repo, r.id, ${role.sql} AS role, r.created_at, r.head, r.refs, r.updated_at, r.last_push, r.open_reviews
          FROM repos r WHERE r.repo > ? AND r.created_at IS NOT NULL AND ${sc.sql} ORDER BY r.repo LIMIT ?`,
    params: [...role.args, after, ...sc.args, limit],
  };
}

/** `GET /api/repos`, `/user/repos`, readableRepos(): one page of `p`'s repositories with their summaries, by name. One query. */
export async function repoPage(env: object, p: Reader, after: string, limit: number): Promise<RepoListItem[]> {
  return (await query(env, "index", repoPageQuery(p, after, limit))).map((r) => ({ ...summary(r), role: r.role }));
}

/**
 * `/api/v3/users/:u/repos`, `/orgs/:o/repos`: one page of `owner`'s repositories that `p` reads,
 * by name: public ones and those `p` reaches, or with `all` (the caller found `p` reads them all)
 * every one. `owner` is the login as created (`acceptance` lists the one-segment handles). `role`
 * is `p`'s effective role (null without one); `p.name` "" is an anonymous reader. One query.
 */
export async function ownerRepoPage(
  env: object,
  p: Reader,
  owner: string,
  all: boolean,
  after: string,
  limit: number,
): Promise<(Omit<RepoListItem, "role"> & { visibility: string; role: string | null })[]> {
  const acceptance = owner.toLowerCase() === "acceptance";
  // `owner/…` handles sort together: from `owner/` up to `owner0` ('0' follows '/').
  const own = acceptance ? "instr(r.repo, '/') = 0" : "r.repo > ? AND r.repo < ?";
  const ownArgs = acceptance ? [] : [`${owner}/`, `${owner}0`];
  // Public ones, and every one `p` reaches by can()'s union; a fine-grained token's list narrows either.
  const r0 = all || p.admin || !p.name ? null : reach(p, "r.id", false);
  const o = only(p, "r.id");
  const sc = (all || p.admin ? "1" : r0 ? `(r.visibility = 'public' OR ${r0.sql})` : "r.visibility = 'public'") + (o ? ` AND ${o.sql}` : "");
  const role = p.admin ? "'admin'" : !p.name ? "NULL" : `(CASE ${rankSql("?", "?", true)} WHEN 3 THEN 'admin' WHEN 2 THEN 'writer' WHEN 1 THEN 'reader' END)`;
  const roleArgs = p.admin || !p.name ? [] : rankArgs(p.name);
  const rows = await query<(SummaryRow & { role: string | null; visibility: string })[]>(env, "index", {
    sql: `SELECT r.repo, r.id, ${role} AS role, r.visibility, r.created_at, r.head, r.refs, r.updated_at, r.last_push, r.open_reviews
          FROM repos r WHERE ${own} AND r.repo > ? AND r.created_at IS NOT NULL AND ${sc} ORDER BY r.repo LIMIT ?`,
    params: [...roleArgs, ...ownArgs, after, ...(r0 ? r0.args : []), ...(o ? o.args : []), Math.min(limit, 1101)],
  });
  return rows.map((r) => ({ ...summary(r), role: r.role, visibility: r.visibility }));
}

/** `/api/v3/orgs/:o/teams/:t/repos`: the index's facts for named repositories (≤ 101 handles, any case). One query. */
export async function reposByName(env: object, names: string[]) {
  if (!names.length) return [];
  const rows = await query<{ repo: string; id: number | null; visibility: string; created_at: number | null; head: string | null; updated_at: number | null; last_push: string | null }[]>(
    env,
    "index",
    {
      sql: `SELECT r.repo, r.id, r.visibility, r.created_at, r.head, r.updated_at, r.last_push
            FROM repos r WHERE lower(r.repo) IN (SELECT value FROM json_each(?)) AND r.created_at IS NOT NULL`,
      params: [JSON.stringify(names.slice(0, 101).map((n) => n.toLowerCase()))],
    },
  );
  return rows.map((r) => ({
    name: r.repo,
    id: r.id,
    visibility: r.visibility,
    createdAt: r.created_at ?? 0,
    defaultBranch: r.head,
    updatedAt: r.updated_at,
    lastPushAt: r.last_push ? ((JSON.parse(r.last_push) as RepoSummaryRow["lastPush"])?.at ?? null) : null,
  }));
}

/**
 * `GET /api/reviews`: one page of reviews and pull requests in visible repositories. `order`
 * "recent" is newest update first, "waiting" oldest first. The cursor is opaque. One query.
 */
export async function reviewPage(
  env: object,
  p: Reader,
  q: { states: string[] | null; repo: string | null; kind?: string | null; order: "recent" | "waiting"; after: string | null; limit: number },
) {
  const key = "review_index.rid";
  const sc = scope(p, key, true);
  const where = [sc.sql];
  const args: (string | number)[] = [...sc.args];
  if (q.states) {
    where.push("state IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(q.states));
  }
  if (q.repo) {
    const r = ofRepo(key, q.repo);
    where.push(r.sql);
    args.push(...r.args);
  }
  if (q.kind) {
    where.push("kind = ?");
    args.push(q.kind);
  }
  const op = q.order === "waiting" ? ">" : "<";
  if (q.after) {
    const m = /^(\d+):(\d+):([a-z_]+):(.*)$/.exec(q.after);
    if (m) {
      where.push(`(updated_at, number, kind, repo) ${op} (?, ?, ?, ?)`);
      args.push(Number(m[1]), Number(m[2]), m[3], m[4]);
    }
  }
  const dir = q.order === "waiting" ? "ASC" : "DESC";
  const role = roleSql(p, key);
  const rows = await query<{ repo: string; kind: string; number: number; updated_at: number; data: string; role: string }[]>(env, "index", {
    sql: `SELECT repo, kind, number, updated_at, data, ${role.sql} AS role FROM review_index WHERE ${where.join(" AND ")}
          ORDER BY updated_at ${dir}, number ${dir}, kind ${dir}, repo ${dir} LIMIT ?`,
    params: [...role.args, ...args, q.limit + 1],
  });
  const more = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    reviews: page.map((r) => {
      const data = JSON.parse(r.data) as Record<string, unknown>;
      return r.kind === "review" ? { ...data, source: `refs/reviews/${r.number}`, repo: r.repo, role: r.role } : { ...data, kind: r.kind, repo: r.repo, role: r.role };
    }),
    cursor: more && last ? `${last.updated_at}:${last.number}:${last.kind}:${last.repo}` : null,
  };
}

/** One probe of the feed: the matching rows, and the feed's head (the cursor when nothing matched). */
function eventQueries(p: Reader, q: EventQuery): [Query<EventRow[]>, Query<{ s: number | null; gone: number | null }[]>] {
  const key = "feed.rid";
  const sc = scope(p, key, true);
  const where = ["seq > ?", sc.sql];
  const args: (string | number)[] = [q.after, ...sc.args];
  if (q.repo) {
    // The handle's current repository only: an old one's under the same name isn't it.
    const r = ofRepo(key, q.repo);
    where.push(r.sql);
    args.push(...r.args);
  }
  if (q.agent) {
    where.push("agent = ?");
    args.push(q.agent);
  }
  if (q.types?.length) {
    where.push("type IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(q.types));
  } else {
    // `review.*` is the deprecated alias of the pull_request family (CHANGELOG 0.1.0, gone in
    // 0.2.0): served only to a reader who names it in `types`, so one act is one event.
    where.push("type NOT LIKE 'review.%'");
  }
  args.push(q.last ?? q.limit);
  return [
    { sql: `SELECT seq, repo, type, agent, agent_id, kind, at, data FROM feed WHERE ${where.join(" AND ")} ORDER BY seq ${q.last ? "DESC" : ""} LIMIT ?`, params: args },
    // The head, and where the 90-day window starts (feed_window: the highest seq deleted).
    { sql: "SELECT (SELECT MAX(seq) FROM feed) AS s, (SELECT through FROM feed_window WHERE id = 1) AS gone", params: [] },
  ];
}

/**
 * A cursor older than the feed's window (FEED_KEEP_MS, 90 days): events after it have been
 * deleted, so a client resuming from it would miss them silently. The answer is 410 with where the
 * window starts (api.ts), so the client knows to resync.
 */
export class CursorGone extends Error {
  constructor(readonly through: number) {
    super("cursor older than the feed's window");
  }
}

async function probe(env: object, p: Reader, q: EventQuery): Promise<{ events: OutEvent[]; cursor: string }> {
  const [rows, [head]] = await batch(env, "index", eventQueries(p, q));
  if (q.after > 0 && head?.gone && q.after < head.gone) throw new CursorGone(head.gone);
  if (q.last) rows.reverse();
  // With `last`, or no match, the cursor is the head: everything up to it has been considered,
  // so filtered readers never rescan.
  const cursor = !q.last && rows.length ? rows[rows.length - 1].seq : Math.max(q.after, head?.s ?? 0);
  return { events: rows.map(outEvent), cursor: String(cursor) };
}

/** `wait=` probes D1 at most this many times, whatever the wait (reads.md decision 3). */
export const WAIT_PROBES = 3;

/**
 * The event feed, filtered to repositories `p` reads. `wait` (seconds, ≤ 30) long-polls by
 * probing at most WAIT_PROBES times (now, then every min(8, wait/3) s) and answering as soon as
 * something matches: a fixed number of subrequests however long the wait.
 */
export async function events(env: object, p: Reader, q: EventQuery): Promise<{ events: OutEvent[]; cursor: string }> {
  const wait = Math.min(q.wait ?? 0, 30);
  const step = Math.min(8, wait / WAIT_PROBES) * 1000;
  let res = await probe(env, p, q);
  for (let i = 1; i < WAIT_PROBES && !q.last && !res.events.length && step > 0; i++) {
    await new Promise((r) => setTimeout(r, step));
    res = await probe(env, p, { ...q, after: Number(res.cursor) });
  }
  return res;
}

/** A feed row that proposes a change: a pull request opened, or a new head pushed to one. */
const PROPOSED = `json_extract(data, '$.action') IN ('opened', 'synchronize')`;

/**
 * Per agent (≤ 100, a page): the live repositories it holds a direct grant on, and when it last
 * pushed or proposed a change anywhere (ms, or null): a ref update, or a pull request it opened
 * or pushed to (refs/for pushes move no branch). One query for the page.
 */
export async function agentStats(env: object, agents: { login: string; id: number }[]): Promise<Record<string, { repos: number; pushedAt: number | null }>> {
  if (!agents.length) return {};
  const rows = await query<{ login: string; repos: number; t: number | null }[]>(env, "index", {
    sql: `SELECT j.value->>'login' AS login,
            (SELECT COUNT(*) FROM access a WHERE a.login = j.value->>'login' AND a.role IS NOT NULL AND a.rid IN (SELECT id FROM repos WHERE id IS NOT NULL)) AS repos,
            (SELECT MAX(t) FROM (
               SELECT MAX(at) AS t FROM feed WHERE agent_id = j.value->>'id' AND type = 'ref.updated'
               UNION ALL SELECT MAX(at) FROM feed WHERE agent = j.value->>'login' AND type = 'ref.updated' AND agent_id IS NULL
               UNION ALL SELECT * FROM (SELECT at FROM feed WHERE agent_id = j.value->>'id' AND type = 'pull_request' AND ${PROPOSED} ORDER BY at DESC LIMIT 1)
               UNION ALL SELECT * FROM (SELECT at FROM feed WHERE agent = j.value->>'login' AND type = 'pull_request' AND agent_id IS NULL AND ${PROPOSED} ORDER BY at DESC LIMIT 1))) AS t
          FROM json_each(?) j`,
    params: [JSON.stringify(agents.slice(0, 100).map((a) => ({ login: a.login, id: a.id })))],
  });
  return Object.fromEntries(rows.map((r) => [r.login, { repos: r.repos, pushedAt: r.t ?? null }]));
}
