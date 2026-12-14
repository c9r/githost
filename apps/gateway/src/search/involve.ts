// Involvement search (projects/platform/notebooks/search.md, S3): the issues and pull requests a
// person is involved in, across repositories, from that person's own Inbox DO, with no global
// table. The Repo DO's outbox puts a snapshot of the item (`involved`) on an issue or pull
// request event when the index would see a change (involveChanged; events/emit.ts); the notify
// consumer sends it to everyone the item involves and
// to the owners of the agents among them (events/notify.ts); each Inbox DO keeps one row per item
// (migrations/inbox/0003-involve.sql) and answers author:, assignee:, mentions:, commenter:,
// review-requested:, involves:, is:, label:, draft: and title words for its principal.
import type { SqlStorage } from "@cloudflare/workers-types";
import { ownValue } from "../own";
import type { RepoRef } from "../events/emit";
import type { MetaQuery } from "./metaquery";
import { type IssueRow, issueRows, type Page } from "./repo";

/**
 * At most this many people of each list go in a snapshot, in login order: ≤ 600 logins of ≤ 39
 * characters, about 25 KB of the event's 120 KB (events/emit.ts MAX_MESSAGE). A delivery carries
 * only its recipient's part (involvedFor), so the lists don't grow what each Inbox is sent.
 * Past it, involvement search doesn't know the rest (docs/api/code.md says so).
 */
export const PEOPLE_MAX = 200;
/** Open items one backfill pass sends (one sendBatch, well under 256 KB). */
export const BACKFILL_PAGE = 10;
export const ALL = Number.MAX_SAFE_INTEGER;

/** An issue or pull request as involvement search keeps it: search's row without the body, and its people. */
export type Involved = Omit<IssueRow, "body" | "score"> & {
  /** Requested reviewers (people, not teams), commenters, and everyone it ever mentioned. */
  reviewers: string[];
  commenters: string[];
  mentions: string[];
};

/** The backfill's message to the notify queue: an open item's snapshot, with no event behind it. */
export const INVOLVE = "githost.involve";
export interface InvolveMessage {
  type: typeof INVOLVE;
  /** Unique per send (the Inbox ignores a delivery it has seen). */
  id: string;
  repo: RepoRef;
  at: string;
  subject: {
    type: "Issue" | "PullRequest";
    number: number;
    title: string;
    url: string;
  };
  involved: Involved;
}

/** The backfill's messages for `items` of `repo`. */
export function involveMessages(
  repo: RepoRef,
  handle: string,
  items: Involved[],
  now: number,
): InvolveMessage[] {
  return items.map((it) => ({
    type: INVOLVE,
    id: `${repo.id ?? repo.full_name}:involve:${it.number}:${it.updated_at}`,
    repo,
    at: new Date(now).toISOString(),
    subject: {
      type: it.pull !== 0 ? "PullRequest" : "Issue",
      number: it.number,
      title: it.title,
      url: `/api/v3/repos/${handle}/${it.pull !== 0 ? "pulls" : "issues"}/${it.number}`,
    },
    involved: it,
  }));
}

/** Snapshots of items `numbers`, as they are now (the Repo DO's SQL). */
export function involvedOf(sql: SqlStorage, numbers: number[]): Involved[] {
  return issueRows(sql, numbers).map(({ body: _b, score: _s, ...r }) => {
    const list = (q: string) =>
      sql
        .exec<{ login: string }>(q, r.number, PEOPLE_MAX)
        .toArray()
        .map((x) => x.login);
    return {
      ...r,
      reviewers: list(
        "SELECT login FROM pull_reviewers WHERE pull = ? AND kind != 'team' ORDER BY login LIMIT ?",
      ),
      commenters: list(
        "SELECT DISTINCT author AS login FROM comments WHERE review = ? ORDER BY author LIMIT ?",
      ),
      mentions: list(
        "SELECT login FROM issue_mentions WHERE issue = ? ORDER BY login LIMIT ?",
      ),
    };
  });
}

/**
 * How far updated_at (and the comment count) may move before an event sends the item again on
 * that alone: involvement search's `updated` sort and filters, and `comments`, are accurate to
 * this. Every event sent its snapshot to everyone involved before, so 100 comments on an issue
 * with 12 people made 1,200 Inbox writes; now they make one.
 */
export const INVOLVE_STEP_MS = 3_600_000;

/** A snapshot's fields that matter to the index, without the ones that move on every event. */
function digestOf(it: Involved): string {
  const { updated_at: _u, comments: _c, ...rest } = it;
  return JSON.stringify(rest);
}

/** Of `items`, those to send: never sent, changed in a field the index uses, or an hour newer. */
export function involveChanged(sql: SqlStorage, items: Involved[]): Involved[] {
  if (items.length === 0) return [];
  const sent = new Map(
    sql
      .exec<{ issue: number; digest: string; updated_at: number }>(
        "SELECT issue, digest, updated_at FROM _involve_sent WHERE issue IN (SELECT value FROM json_each(?))",
        JSON.stringify(items.map((i) => i.number)),
      )
      .toArray()
      .map((r) => [r.issue, r]),
  );
  return items.filter((it) => {
    const s = sent.get(it.number);
    return (
      s === undefined ||
      s.digest !== digestOf(it) ||
      it.updated_at - s.updated_at >= INVOLVE_STEP_MS
    );
  });
}

/** Record `items` as sent (after the send succeeded, so a failed one goes again). */
export function involveSent(sql: SqlStorage, items: Involved[]): void {
  for (const it of items)
    sql.exec(
      "INSERT OR REPLACE INTO _involve_sent (issue, digest, updated_at) VALUES (?, ?, ?)",
      it.number,
      digestOf(it),
      it.updated_at,
    );
}

/** The issue or pull request an event is about, if any (it carries a snapshot). */
export function itemOf(ev: {
  type: string;
  notify?:
    | { subject: { type: string; number?: number | undefined } }
    | undefined;
}): number | undefined {
  const s = ev.notify?.subject;
  return s !== undefined &&
    (s.type === "Issue" || s.type === "PullRequest") &&
    typeof s.number === "number"
    ? s.number
    : undefined;
}

/** Everyone `item` involves, once each (any case), its author first. */
/**
 * The snapshot as one recipient's Inbox needs it: the people lists cut to the recipient and the
 * agents it owns (`agentOwners`: lowercased agent → its owner), since an Inbox answers only for
 * its own principal and its agents.
 */
export function involvedFor(
  item: Involved,
  login: string,
  agentOwners: ReadonlyMap<string, string>,
): Involved {
  const me = login.toLowerCase();
  const mine = (l: string) =>
    l.toLowerCase() === me ||
    agentOwners.get(l.toLowerCase())?.toLowerCase() === me;
  return {
    ...item,
    reviewers: item.reviewers.filter(mine),
    commenters: item.commenters.filter(mine),
    mentions: item.mentions.filter(mine),
  };
}

export function peopleOf(item: Involved): string[] {
  const seen = new Map<string, string>();
  for (const l of [
    item.author,
    ...item.assignees,
    ...item.reviewers,
    ...item.commenters,
    ...item.mentions,
  ])
    if (l !== "" && !seen.has(l.toLowerCase())) seen.set(l.toLowerCase(), l);
  return [...seen.values()];
}

/**
 * One backfill page (the alarm's, change 3 of the plan): the next open items above the cursor, to
 * send to their people's Inbox DOs; closed ones enter at their next event. Returns the snapshots
 * and the cursor to store once they're sent (ALL when no open item is left).
 */
export function involveBackfill(
  sql: SqlStorage,
): { items: Involved[]; through: number } | null {
  const at = Number(
    sql
      .exec<{ v: string }>(
        "SELECT v FROM meta WHERE k = 'involve_backfill_through'",
      )
      .toArray()[0]?.v ?? ALL,
  );
  if (at >= ALL) return null;
  const open = sql
    .exec<{ number: number }>(
      `SELECT i.number FROM issues i LEFT JOIN reviews r ON r.id = i.number AND i.pull = 1
       WHERE i.number > ? AND i.state = 'open' AND coalesce(r.state, 'open') NOT IN ('merged', 'closed') ORDER BY i.number LIMIT ?`,
      at,
      BACKFILL_PAGE,
    )
    .toArray()
    .map((r) => r.number);
  const last = open.at(-1);
  return {
    items: involvedOf(sql, open),
    through: last === undefined || open.length < BACKFILL_PAGE ? ALL : last,
  };
}

// ---- the Inbox DO's side ----

type Raw = Omit<
  Involved,
  "labels" | "assignees" | "reviewers" | "commenters" | "mentions"
> & {
  repo_name: string;
  labels: string;
  assignees: string;
  reviewers: string;
  commenters: string;
  mentions: string;
};

/** Keep `item` of `repo` (newer or as new as the row held; an older snapshot is ignored). True if kept. */
export function keepInvolved(
  sql: SqlStorage,
  repo: RepoRef & { handle: string },
  item: Involved,
): boolean {
  const old = sql
    .exec<{ id: number; updated_at: number; repo_id: number }>(
      "SELECT id, updated_at, repo_id FROM involved WHERE repo_name = ? AND number = ?",
      repo.handle,
      item.number,
    )
    .toArray()[0];
  // A repository made again under the name is another one: its rows replace the old one's as they come.
  // involved.repo_id is NOT NULL (inbox migration 3): a repository without a stored id is 0 there.
  const repoId = repo.id ?? 0;
  if (
    old !== undefined &&
    old.repo_id === repoId &&
    old.updated_at > item.updated_at
  )
    return false;
  const j = JSON.stringify;
  if (old !== undefined)
    sql.exec("DELETE FROM involved_fts WHERE rowid = ?", old.id);
  const id = sql
    .exec<{ id: number }>(
      `INSERT INTO involved (repo_name, repo_id, repo, number, pull, title, author, author_kind, author_id, author_owner, author_owner_type, state, state_reason, merged, draft, labels, assignees,
                             reviewers, commenters, mentions, comments, created_at, updated_at, closed_at, merged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo_name, number) DO UPDATE SET repo_id = excluded.repo_id, repo = excluded.repo, pull = excluded.pull, title = excluded.title,
         author = excluded.author, author_kind = excluded.author_kind, author_id = excluded.author_id, author_owner = excluded.author_owner, author_owner_type = excluded.author_owner_type, state = excluded.state, state_reason = excluded.state_reason, merged = excluded.merged, draft = excluded.draft,
         labels = excluded.labels, assignees = excluded.assignees, reviewers = excluded.reviewers, commenters = excluded.commenters, mentions = excluded.mentions,
         comments = excluded.comments, created_at = excluded.created_at, updated_at = excluded.updated_at, closed_at = excluded.closed_at, merged_at = excluded.merged_at
       RETURNING id`,
      repo.handle,
      repoId,
      j({
        id: repo.id,
        full_name: repo.full_name,
        visibility: repo.visibility,
      }),
      item.number,
      item.pull,
      item.title,
      item.author,
      item.author_kind ?? null,
      item.author_id ?? null,
      item.author_owner ?? null,
      item.author_owner !== null ? (item.author_owner_type ?? null) : null,
      item.state,
      item.state_reason,
      item.merged,
      item.draft,
      j(item.labels),
      j(item.assignees),
      j(item.reviewers),
      j(item.commenters),
      j(item.mentions),
      item.comments,
      item.created_at,
      item.updated_at,
      item.closed_at,
      item.merged_at,
    )
    .one().id;
  sql.exec(
    "INSERT INTO involved_fts (rowid, title) VALUES (?, ?)",
    id,
    item.title,
  );
  return true;
}

const LISTS: Record<string, string> = {
  assignee: "assignees",
  review_requested: "reviewers",
  commenter: "commenters",
  mention: "mentions",
};

function personSql(
  role: string | undefined,
  login: string,
  args: unknown[],
): string {
  const parts: string[] = [];
  if (role === undefined || role === "author") {
    parts.push("v.author = ?");
    args.push(login);
  }
  for (const [r, col] of Object.entries(LISTS))
    if (role === undefined || role === r) {
      parts.push(
        `EXISTS (SELECT 1 FROM json_each(v.${col}) WHERE lower(value) = lower(?))`,
      );
      args.push(login);
    }
  const [only, ...others] = parts;
  return only !== undefined && others.length === 0
    ? only
    : `(${parts.join(" OR ")})`;
}

/**
 * A page of the principal's involvement matching `q` (people already resolved to logins), in the
 * repositories `readable` names (handles), and the total. Title words only: bodies and comments
 * aren't kept here (a repo: search reads them).
 */
export function searchInvolved(
  sql: SqlStorage,
  q: MetaQuery,
  readable: string[],
  kinds: { issues: boolean; pulls: boolean },
  p: Page,
): { total: number; rows: (Involved & { repo: string; repo_ref: RepoRef })[] } {
  const w: string[] = ["v.repo_name IN (SELECT value FROM json_each(?))"];
  const args: unknown[] = [JSON.stringify(readable)];
  if (!kinds.issues) w.push("v.pull = 1");
  if (!kinds.pulls) w.push("v.pull = 0");
  let join = "";
  if (q.words.length > 0) {
    if (q.cols !== undefined && !q.cols.includes("title")) w.push("0");
    else {
      join = "JOIN involved_fts f ON f.rowid = v.id AND involved_fts MATCH ?";
      args.unshift(
        q.words.map((x) => `"${x.replace(/"/g, '""')}"*`).join(" AND "),
      );
    }
  }
  for (const person of q.people)
    w.push(personSql(person.roles?.[0], person.login, args));
  for (const l of q.labels) {
    w.push(
      "EXISTS (SELECT 1 FROM json_each(v.labels) WHERE lower(value->>'name') = lower(?))",
    );
    args.push(l);
  }
  const IS: Record<string, string> = {
    issue: "v.pull = 0",
    pr: "v.pull = 1",
    open: "v.state = 'open'",
    closed: "v.state = 'closed'",
    merged: "v.merged = 1",
    unmerged: "(v.pull = 1 AND v.merged = 0 AND v.state = 'closed')",
    draft: "v.draft = 1",
  };
  for (const v of q.is) w.push(IS[v] ?? "1");
  for (const v of q.no)
    w.push(
      v === "label"
        ? "json_array_length(v.labels) = 0"
        : "json_array_length(v.assignees) = 0",
    );
  if (q.draft !== undefined)
    w.push(q.draft ? "v.draft = 1" : "(v.pull = 1 AND v.draft = 0)");
  const COLS: Record<string, string> = {
    created_at: "v.created_at",
    updated_at: "v.updated_at",
    closed_at: "v.closed_at",
    merged_at: "v.merged_at",
    comments: "v.comments",
  };
  for (const [col, r] of [
    ...Object.entries(q.ranges),
    ...Object.entries(q.nums),
  ]) {
    const c = COLS[col] ?? "NULL";
    if (r.lo !== undefined) {
      w.push(`${c} >= ?`);
      args.push(r.lo);
    }
    if (r.hi !== undefined) {
      w.push(`${c} < ?`);
      args.push(r.hi);
    }
  }
  const from = `FROM involved v ${join} WHERE ${w.join(" AND ")}`;
  const total = sql
    .exec<{ n: number }>(`SELECT count(*) AS n ${from}`, ...args)
    .one().n;
  const dir = p.order === "asc" ? "ASC" : "DESC";
  const SORT: Record<string, string> = {
    created: "v.created_at",
    updated: "v.updated_at",
    comments: "v.comments",
  };
  const sorted = p.sort !== undefined ? ownValue(SORT, p.sort) : undefined;
  const order =
    sorted !== undefined
      ? `${sorted} ${dir}`
      : join !== ""
        ? `f.rank ${p.order === "asc" ? "DESC" : "ASC"}, v.updated_at DESC`
        : `v.updated_at ${dir}`;
  const rows = sql
    .exec<Raw & { repo: string }>(
      `SELECT v.* ${from} ORDER BY ${order}, v.id DESC LIMIT ? OFFSET ?`,
      ...args,
      p.limit,
      p.offset,
    )
    .toArray();
  return {
    total,
    rows: rows.map((r) => ({
      ...r,
      repo: r.repo_name,
      repo_ref: JSON.parse(r.repo) as RepoRef,
      labels: JSON.parse(r.labels) as Involved["labels"],
      assignees: JSON.parse(r.assignees) as string[],
      reviewers: JSON.parse(r.reviewers) as string[],
      commenters: JSON.parse(r.commenters) as string[],
      mentions: JSON.parse(r.mentions) as string[],
    })),
  };
}

/** An open item a principal holds (author, assignee or requested reviewer): retiring it hands these back. */
export type OpenWork = {
  id: number;
  repo: RepoRef;
  number: number;
  pull: boolean;
};

/**
 * A page of `login`'s open work from its own involvement index, after row `after`, by row id (an
 * item's row keeps its id as it changes, so a page cursor stays put while handing back moves the
 * items): items it authored, is assigned or is a requested reviewer of. One indexed scan.
 */
export function openWork(
  sql: SqlStorage,
  login: string,
  after: number,
  limit: number,
): OpenWork[] {
  const args: unknown[] = [after];
  const who = ["author", "assignee", "review_requested"]
    .map((r) => personSql(r, login, args))
    .join(" OR ");
  return sql
    .exec<{ id: number; repo: string; number: number; pull: number }>(
      `SELECT v.id, v.repo, v.number, v.pull FROM involved v WHERE v.id > ? AND v.state = 'open' AND (${who}) ORDER BY v.id LIMIT ?`,
      ...args,
      limit,
    )
    .toArray()
    .map((r) => ({
      id: r.id,
      repo: JSON.parse(r.repo) as RepoRef,
      number: r.number,
      pull: r.pull !== 0,
    }));
}
