// The threads aspect's tables (threads, seen, marks): the notification list. Only this module writes
// them; slots (a ring, a fold, a look, an ack) and push (presence) call these functions rather than
// writing the rows. A thread's change and a message's text are its slot's, read by a join.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/threads/0001-threads.sql";
import migration0002 from "../../../migrations/threads/0002-who.sql";
import migration0003 from "../../../migrations/threads/0003-unread.sql";
import migration0004 from "../../../migrations/threads/0004-retired.sql";
import type { Migration } from "@githost/lib/migrate";
import { READY_FOR_YOU } from "@githost/github-shapes/notifications";
import { scopeTerm } from "../inbox-scope.ts";
import {
  actorOf,
  netChangeOf,
  parseText,
  reachOf,
  repoRefOf,
  stored,
  subjectOf,
  watchMatchOf,
} from "../inbox-json.ts";
import type { Role } from "../../repo/actions.ts";
import type * as Inbox from "../inbox.ts";

const threadsMigrations: readonly Migration[] = [
  { aspect: "threads", version: 1, name: "threads", sql: migration0001 },
  { aspect: "threads", version: 2, name: "who", sql: migration0002 },
  { aspect: "threads", version: 3, name: "unread", sql: migration0003 },
  { aspect: "threads", version: 4, name: "retired", sql: migration0004 },
];

/** The most the unread count counts (countUnread): past it, the header says "99+". */
const UNREAD_MOST = 100;

/** How long an event is remembered as seen: far past any queue's retries. */
const SEEN_MS = 7 * 86_400_000;

/** The reasons GitHub's `participating` keeps. */
const PARTICIPATING: readonly string[] = [
  "author",
  "comment",
  "mention",
  "review_requested",
  "assign",
  "state_change",
  "team_mention",
  "delegated",
];

type ThreadRow = {
  readonly threadId: number;
  readonly repo: string | null;
  readonly subject: string;
  readonly reason: string;
  readonly unread: number;
  readonly updatedAt: number;
  readonly lastReadAt: number | null;
  readonly actor: string | null;
  readonly relation: string | null;
  readonly role: string | null;
  readonly retiredMentionId: number | null;
  readonly watch: string | null;
  readonly reach: string | null;
  readonly change: string | null;
  readonly text: string | null;
};

// A thread's change is its slot's (null once read); a thread with no repository shows its slot's
// message, which a read keeps.
const COLUMNS =
  "t.thread_id AS threadId, t.repo, t.subject, t.reason, t.unread, t.updated_at AS updatedAt, " +
  "t.last_read_at AS lastReadAt, t.actor, t.relation, t.role, t.retired_mention_id AS retiredMentionId, t.watch, " +
  "s.reach, s.change, CASE WHEN t.repo_id IS NULL THEN json_extract(s.now_facets, '$.message[0]') END AS text " +
  "FROM threads t LEFT JOIN slots s ON s.key = t.key";

const RELATIONS: readonly Inbox.Relation[] = [
  "person",
  "tree",
  "teammate",
  "reader",
];
const ROLES: readonly Role[] = ["read", "triage", "write", "maintain", "admin"];

/** A stored relation, or null for none (or one this version doesn't know). */
const relationOf = (v: string | null): Inbox.Relation | null =>
  RELATIONS.find((r) => r === v) ?? null;
const roleOf = (v: string | null): Role | null =>
  ROLES.find((r) => r === v) ?? null;

/** A row as the contract answers it; undefined when its stored JSON doesn't read. */
function threadOf(r: ThreadRow): Inbox.Thread | undefined {
  const subject = subjectOf(parseText(r.subject));
  if (subject === undefined) return undefined;
  const unread = r.unread !== 0;
  return {
    threadId: r.threadId,
    repo: stored(r.repo, repoRefOf) ?? null,
    subject,
    reason: r.reason,
    unread,
    updatedAt: r.updatedAt,
    lastReadAt: r.lastReadAt,
    actor: stored(r.actor, actorOf) ?? null,
    relation: relationOf(r.relation),
    role: roleOf(r.role),
    retiredMentionId: r.retiredMentionId,
    watch: stored(r.watch, watchMatchOf) ?? null,
    reach: unread ? (reachOf(r.reach) ?? null) : null,
    change: unread ? (stored(r.change, netChangeOf) ?? null) : null,
    text: typeof r.text === "string" ? r.text : null,
  };
}

const keep = (t: Inbox.Thread | undefined): t is Inbox.Thread =>
  t !== undefined;

// ---- seen ----

function seenHas(sql: SqlStorage, event: string): boolean {
  return (
    sql
      .exec<{ event: string }>("SELECT event FROM seen WHERE event = ?", event)
      .toArray().length > 0
  );
}

/** Remember the event, and forget those older than a week. */
function seenAdd(sql: SqlStorage, event: string, now: number): void {
  sql
    .exec(
      "INSERT INTO seen (event, at) VALUES (?, ?) ON CONFLICT (event) DO NOTHING RETURNING event",
      event,
      now,
    )
    .toArray();
  sql
    .exec("DELETE FROM seen WHERE at < ? RETURNING event", now - SEEN_MS)
    .toArray();
}

// ---- a thread's rows, for slots ----

type ThreadState = {
  readonly threadId: number;
  readonly unread: number;
  readonly done: number;
  readonly watch: string | null;
  readonly reason: string;
  readonly repoId: number | null;
  readonly subject: string;
};

function selectThreadByKey(
  sql: SqlStorage,
  key: string,
): ThreadState | undefined {
  return sql
    .exec<ThreadState>(
      "SELECT thread_id AS threadId, unread, done, watch, reason, repo_id AS repoId, subject " +
        "FROM threads WHERE key = ?",
      key,
    )
    .toArray()[0];
}

/** Whether a thread was read, and when it last was: for a message, what its sender may ask. */
function selectReadByKey(
  sql: SqlStorage,
  key: string,
): { readonly unread: number; readonly lastReadAt: number | null } | undefined {
  return sql
    .exec<{ unread: number; lastReadAt: number | null }>(
      "SELECT unread, last_read_at AS lastReadAt FROM threads WHERE key = ?",
      key,
    )
    .toArray()[0];
}

function selectThreadById(
  sql: SqlStorage,
  threadId: number,
): (ThreadState & { readonly key: string }) | undefined {
  return sql
    .exec<ThreadState & { readonly key: string }>(
      "SELECT thread_id AS threadId, key, unread, done, watch, reason, repo_id AS repoId, subject " +
        "FROM threads WHERE thread_id = ?",
      threadId,
    )
    .toArray()[0];
}

/** What a ring or a fold writes. */
interface ThreadWrite {
  readonly key: string;
  readonly repo: Inbox.RepoRef | null;
  readonly subject: Inbox.Subject;
  readonly reason: string;
  readonly at: number;
  readonly actor: Inbox.ActorRef | null;
  /** Who's asking, as the turn read it (null: not an agent's line, or no actor). */
  readonly relation: Inbox.Relation | null;
  readonly role: Role | null;
  readonly retiredMentionId: number | null;
  readonly watch: Inbox.WatchMatch | null;
}

const json = (v: unknown): string | null =>
  v === null ? null : JSON.stringify(v);

/** The slot rang: its thread is unread again, with the newest reason. Its id. */
function ringThread(sql: SqlStorage, w: ThreadWrite): number {
  return sql
    .exec<{ threadId: number }>(
      "INSERT INTO threads (key, repo_id, repo, subject, reason, unread, done, updated_at, actor, relation, role, retired_mention_id, watch) " +
        "VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (key) DO UPDATE SET subject = excluded.subject, reason = excluded.reason, unread = 1, done = 0, " +
        "actor = excluded.actor, relation = excluded.relation, role = excluded.role, retired_mention_id = excluded.retired_mention_id, watch = excluded.watch, " +
        "updated_at = MAX(threads.updated_at, excluded.updated_at) " +
        "RETURNING thread_id AS threadId",
      w.key,
      w.repo?.repoId ?? null,
      json(w.repo),
      JSON.stringify(w.subject),
      w.reason,
      w.at,
      json(w.actor),
      w.relation,
      w.role,
      w.retiredMentionId,
      json(w.watch),
    )
    .one().threadId;
}

/** A change folded into an unread thread: it keeps its time and reason. */
function foldThread(sql: SqlStorage, w: ThreadWrite): void {
  sql
    .exec(
      "UPDATE threads SET subject = ?, actor = ?, relation = ?, role = ?, retired_mention_id = ?, watch = ? WHERE key = ? RETURNING thread_id",
      JSON.stringify(w.subject),
      json(w.actor),
      w.relation,
      w.role,
      w.retiredMentionId,
      json(w.watch),
      w.key,
    )
    .toArray();
}

/** An account notice is its own thread, keyed by its event: once written, a resend changes nothing. */
function insertNotice(sql: SqlStorage, w: ThreadWrite): number | undefined {
  return sql
    .exec<{ threadId: number }>(
      "INSERT INTO threads (key, repo_id, repo, subject, reason, unread, done, updated_at, actor, retired_mention_id, watch) " +
        "VALUES (?, NULL, NULL, ?, ?, 1, 0, ?, ?, ?, NULL) ON CONFLICT (key) DO NOTHING " +
        "RETURNING thread_id AS threadId",
      w.key,
      JSON.stringify(w.subject),
      w.reason,
      w.at,
      json(w.actor),
      w.retiredMentionId,
    )
    .toArray()[0]?.threadId;
}

/** The most actors a folded notice keeps by id: past it, it counts on, naming no more. */
const FOLDED_KEPT = 200;

/**
 * An account notice that shares its cause with others (its subject's `id`, an incident): one thread
 * for them all, unread again with each new one. Its title counts the distinct actors it has folded:
 * the notice's own title for one, `many`'s with `{n}` for more ("23 of your agents stopped at once"),
 * linking `many`'s page. One cause, one line (program#393 journey 6). Its thread, or undefined.
 */
function foldNotice(sql: SqlStorage, w: ThreadWrite): number | undefined {
  const held = sql
    .exec<{ subject: string }>(
      "SELECT subject FROM threads WHERE key = ?",
      w.key,
    )
    .toArray()[0];
  const before = held === undefined ? [] : (foldedOf(held.subject) ?? []);
  const actor = w.actor?.accountId;
  const folded =
    actor === undefined || before.includes(actor)
      ? before
      : [...before, actor].slice(-FOLDED_KEPT);
  const many = w.subject.many;
  const n = folded.length;
  const subject: Inbox.Subject =
    n > 1 && many !== undefined
      ? {
          ...w.subject,
          title: many.title.replaceAll("{n}", String(n)),
          url: many.url,
          folded,
        }
      : { ...w.subject, folded };
  return sql
    .exec<{ threadId: number }>(
      "INSERT INTO threads (key, repo_id, repo, subject, reason, unread, done, updated_at, actor, retired_mention_id, watch) " +
        "VALUES (?, NULL, NULL, ?, ?, 1, 0, ?, ?, ?, NULL) ON CONFLICT (key) DO UPDATE SET " +
        "subject = excluded.subject, unread = 1, done = 0, updated_at = MAX(threads.updated_at, excluded.updated_at), actor = excluded.actor " +
        "RETURNING thread_id AS threadId",
      w.key,
      JSON.stringify(subject),
      w.reason,
      w.at,
      json(w.actor),
      w.retiredMentionId,
    )
    .toArray()[0]?.threadId;
}

/** The actors a stored subject has folded; undefined when it has none or doesn't read. */
function foldedOf(subject: string): readonly number[] | undefined {
  let v: unknown;
  try {
    v = JSON.parse(subject);
  } catch {
    return undefined;
  }
  const folded: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "folded") : undefined;
  return Array.isArray(folded) && folded.every((x) => Number.isSafeInteger(x))
    ? folded.filter((x): x is number => typeof x === "number")
    : undefined;
}

/** Net nothing settled: an unread thread from an earlier ring says what's no longer so. */
function withdrawThread(sql: SqlStorage, key: string): void {
  sql
    .exec(
      "UPDATE threads SET unread = 0 WHERE key = ? AND unread = 1 RETURNING thread_id",
      key,
    )
    .toArray();
}

/** The subjects behind `keys` were read (a look, an ack, a page view): their threads are read. */
function readKeys(sql: SqlStorage, keys: readonly string[], now: number): void {
  for (const key of keys)
    sql
      .exec(
        "UPDATE threads SET unread = 0, last_read_at = ? WHERE key = ? AND unread = 1 AND done = 0 RETURNING thread_id",
        now,
        key,
      )
      .toArray();
}

// ---- the routes ----

/**
 * The list: unread unless `all`, newest first, a page after `cursor`. Done threads never. `next`
 * follows the page's last row read, so a row left out (a subject no longer understood) never ends
 * the list early.
 */
function listThreads(
  sql: SqlStorage,
  q: Inbox.ThreadsQuery,
  after: { readonly updatedAt: number; readonly threadId: number } | null,
  scope: Inbox.Scope | null,
): Inbox.ThreadsAnswer {
  const scoped = scopeTerm(scope, "t");
  const where = ["t.done = 0", scoped.sql];
  const args: (string | number)[] = [...scoped.args];
  if (!q.all) where.push("t.unread = 1");
  if (q.participating) {
    where.push("t.reason IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(PARTICIPATING));
  }
  if (q.since !== null) {
    where.push("t.updated_at >= ?");
    args.push(q.since);
  }
  if (q.before !== null) {
    where.push("t.updated_at < ?");
    args.push(q.before);
  }
  if (q.repoId !== null) {
    where.push("t.repo_id = ?");
    args.push(q.repoId);
  }
  if (q.reason !== undefined) {
    where.push("t.reason = ?");
    args.push(q.reason);
  }
  if (q.ready === true) {
    where.push(
      "t.reason <> 'message' AND " +
        "(t.reason = 'account' OR t.reason IN (SELECT value FROM json_each(?)))",
    );
    args.push(JSON.stringify(READY_FOR_YOU));
  }
  if (q.place === "repository") where.push("t.repo_id IS NOT NULL");
  if (q.place === "account") where.push("t.repo_id IS NULL");
  if (after !== null) {
    where.push("(t.updated_at < ? OR (t.updated_at = ? AND t.thread_id < ?))");
    args.push(after.updatedAt, after.updatedAt, after.threadId);
  }
  const rows = sql
    .exec<ThreadRow>(
      "SELECT " +
        COLUMNS +
        " WHERE " +
        where.join(" AND ") +
        " ORDER BY t.updated_at DESC, t.thread_id DESC LIMIT ? OFFSET ?",
      ...args,
      q.limit,
      q.skip ?? 0,
    )
    .toArray();
  const last = rows.at(-1);
  return {
    threads: rows.map(threadOf).filter(keep),
    next:
      rows.length === q.limit && last !== undefined
        ? String(last.updatedAt) + "." + String(last.threadId)
        : null,
  };
}

/** One thread, not done, within the scope. */
function getThread(
  sql: SqlStorage,
  threadId: number,
  scope: Inbox.Scope | null,
): Inbox.Thread | undefined {
  const scoped = scopeTerm(scope, "t");
  const r = sql
    .exec<ThreadRow>(
      "SELECT " +
        COLUMNS +
        " WHERE t.thread_id = ? AND t.done = 0 AND " +
        scoped.sql,
      threadId,
      ...scoped.args,
    )
    .toArray()[0];
  return r === undefined ? undefined : threadOf(r);
}

/** The thread a slot key names, for the agents' channel. */
function getThreadByKey(
  sql: SqlStorage,
  key: string,
): Inbox.Thread | undefined {
  const r = sql
    .exec<ThreadRow>("SELECT " + COLUMNS + " WHERE t.key = ?", key)
    .toArray()[0];
  return r === undefined ? undefined : threadOf(r);
}

/**
 * The unread open threads, counted to at most UNREAD_MOST: the header's dot and its label ("99+")
 * need no more, and then every signed-in page's chrome costs the same however many there are.
 */
function countUnread(sql: SqlStorage, scope: Inbox.Scope | null): number {
  const scoped = scopeTerm(scope);
  return sql
    .exec<{ n: number }>(
      // threads_unread, named: without statistics the planner takes threads_list (done=?) and
      // reads every open thread kept, read or not, on every signed-in page.
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM threads INDEXED BY threads_unread WHERE unread = 1 AND done = 0 AND " +
        scoped.sql +
        " LIMIT ?)",
      ...scoped.args,
      UNREAD_MOST,
    )
    .one().n;
}

/** Read one thread. Its key, or undefined when there's no such thread (or it's done). */
function readThread(
  sql: SqlStorage,
  threadId: number,
  now: number,
): string | undefined {
  const t = selectThreadById(sql, threadId);
  if (t === undefined || t.done !== 0) return undefined;
  sql
    .exec(
      "UPDATE threads SET unread = 0, last_read_at = ? WHERE thread_id = ? AND unread = 1 RETURNING thread_id",
      now,
      threadId,
    )
    .toArray();
  return t.key;
}

/** Read everything updated up to `lastReadAt` (in one repository, or all). The keys read. */
function readUpTo(
  sql: SqlStorage,
  lastReadAt: number,
  repoId: number | null,
  now: number,
  scope: Inbox.Scope | null,
): string[] {
  const scoped = scopeTerm(scope);
  return sql
    .exec<{ key: string }>(
      "UPDATE threads SET unread = 0, last_read_at = ? " +
        "WHERE unread = 1 AND done = 0 AND updated_at <= ? AND (? IS NULL OR repo_id = ?) AND " +
        scoped.sql +
        " RETURNING key",
      now,
      lastReadAt,
      repoId,
      repoId,
      ...scoped.args,
    )
    .toArray()
    .map((r) => r.key);
}

/** Done: out of the list for good (until it rings again). Its key, or undefined. */
function doneThread(sql: SqlStorage, threadId: number): string | undefined {
  return sql
    .exec<{ key: string }>(
      "UPDATE threads SET done = 1, unread = 0 WHERE thread_id = ? RETURNING key",
      threadId,
    )
    .toArray()[0]?.key;
}

/**
 * Move the read marker for `thing` to `at` unless it's already later (two tabs can't move it back);
 * `at` 0 only reads. Where it stood before.
 */
function moveMark(sql: SqlStorage, thing: string, at: number): number | null {
  const before =
    sql
      .exec<{ at: number }>("SELECT at FROM marks WHERE thing = ?", thing)
      .toArray()[0]?.at ?? null;
  if (at > (before ?? 0))
    sql
      .exec(
        "INSERT INTO marks (thing, at) VALUES (?, ?) " +
          "ON CONFLICT (thing) DO UPDATE SET at = MAX(marks.at, excluded.at) RETURNING thing",
        thing,
        at,
      )
      .toArray();
  return before;
}

/**
 * Retention's page: delete at most `limit` threads last updated before `before`, oldest first.
 * Returns how many went, so the caller knows whether a page was full.
 */
function pruneThreads(sql: SqlStorage, before: number, limit: number): number {
  return sql
    .exec<{ readonly key: string }>(
      "DELETE FROM threads WHERE thread_id IN (SELECT thread_id FROM threads " +
        "WHERE updated_at < ? ORDER BY updated_at LIMIT ?) RETURNING key",
      before,
      limit,
    )
    .toArray().length;
}

/** When the oldest thread was last updated; null with none. */
function oldestThread(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly updatedAt: number }>(
        "SELECT updated_at AS updatedAt FROM threads ORDER BY updated_at LIMIT 1",
      )
      .toArray()[0]?.updatedAt ?? null
  );
}

export type { ThreadState, ThreadWrite };
export {
  UNREAD_MOST,
  oldestThread as oldest,
  pruneThreads as prune,
  countUnread,
  doneThread as done,
  foldThread as fold,
  getThread as get,
  getThreadByKey as getByKey,
  foldNotice,
  insertNotice,
  listThreads as list,
  moveMark,
  readKeys,
  readThread as read,
  readUpTo,
  ringThread as ring,
  seenAdd,
  seenHas,
  selectReadByKey as selectRead,
  selectThreadById as selectById,
  selectThreadByKey as selectByKey,
  threadsMigrations as migrations,
  withdrawThread as withdraw,
};
