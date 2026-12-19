// The reviews aspect's table: the Tenant's repositories' issues and pull requests.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/reviews/0001-reviews.sql";
import migration0002 from "../../../migrations/reviews/0002-details.sql";
import migration0003 from "../../../migrations/reviews/0003-search.sql";
import migration0004 from "../../../migrations/reviews/0004-text.sql";
import migration0005 from "../../../migrations/reviews/0005-verdicts.sql";
import migration0006 from "../../../migrations/reviews/0006-waiting.sql";
import migration0007 from "../../../migrations/reviews/0007-people.sql";
import migration0008 from "../../../migrations/reviews/0008-labels.sql";
import migration0009 from "../../../migrations/reviews/0009-dates-queue.sql";
import migration0010 from "../../../migrations/reviews/0010-parent-type.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as ReachSql from "../reach/reach-sql.ts";
import type * as Reviews from "./reviews.ts";

const reviewsMigrations: readonly Migration[] = [
  { aspect: "reviews", version: 1, name: "reviews", sql: migration0001 },
  { aspect: "reviews", version: 2, name: "details", sql: migration0002 },
  { aspect: "reviews", version: 3, name: "search", sql: migration0003 },
  { aspect: "reviews", version: 4, name: "text", sql: migration0004 },
  { aspect: "reviews", version: 5, name: "verdicts", sql: migration0005 },
  { aspect: "reviews", version: 6, name: "waiting", sql: migration0006 },
  { aspect: "reviews", version: 7, name: "people", sql: migration0007 },
  { aspect: "reviews", version: 8, name: "labels", sql: migration0008 },
  { aspect: "reviews", version: 9, name: "dates-queue", sql: migration0009 },
  { aspect: "reviews", version: 10, name: "parent-type", sql: migration0010 },
];

/** review_people's roles: the bits of `roles`. */
const ASSIGNED = 1;
const REQUESTED = 2;
const MENTIONED = 4;
const COMMENTED = 8;

/** Add `role` to each of `ids` on the entry, while it's held (each once, by the key). */
function addPeople(
  sql: SqlStorage,
  repoId: number,
  number: number,
  ids: readonly number[],
  role: number,
): void {
  if (ids.length === 0) return;
  sql.exec(
    "INSERT INTO review_people (repo_id, number, account_id, roles) " +
      "SELECT ?, ?, value, ? FROM json_each(?) " +
      "WHERE EXISTS (SELECT 1 FROM reviews WHERE repo_id = ? AND number = ?) " +
      "ON CONFLICT (repo_id, number, account_id) DO UPDATE SET roles = roles | excluded.roles",
    repoId,
    number,
    role,
    JSON.stringify([...new Set(ids)]),
    repoId,
    number,
  );
}

/**
 * Who an event adds to an entry: its mentions and a comment's author. These only grow, so they're
 * added whatever the delivery's order (a late one adds what it adds, and a repeat nothing).
 */
function addedPeople(
  sql: SqlStorage,
  repoId: number,
  number: number,
  added: Reviews.PeopleAdded,
): void {
  addPeople(sql, repoId, number, added.mentioned, MENTIONED);
  if (added.commenter !== null)
    addPeople(sql, repoId, number, [added.commenter], COMMENTED);
}

/** A label's name as label: matches it (GitHub's are case-insensitive). */
const labelKey = (name: string): string => name.toLowerCase();

/** A repository's label as it stands now: one row, however many entries carry it. */
function putLabel(sql: SqlStorage, repoId: number, l: Reviews.Label): void {
  sql.exec(
    "INSERT INTO repo_labels (repo_id, label_id, name, name_lc, color, deleted) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (repo_id, label_id) DO UPDATE SET name = excluded.name, name_lc = excluded.name_lc, " +
      "color = excluded.color, deleted = excluded.deleted",
    repoId,
    l.labelId,
    l.name,
    labelKey(l.name),
    l.color,
    l.deleted ? 1 : 0,
  );
}

/**
 * Write an entry unless a newer one is already here (deliveries may arrive late), and index its
 * title and `text` (its body and comments) for search.
 */
function upsertReview(
  sql: SqlStorage,
  e: Reviews.Entry,
  text: string,
  at: number,
): void {
  // A pull's wait restarts at `at` (the event's time) when whom it waits on changes.
  const waiting = e.pull === null ? null : JSON.stringify(e.pull.waitingOn);
  const row = sql
    .exec<{ readonly rowid: number }>(
      "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, comments, pull, " +
        "waiting_key, waiting_since, created_at, closed_at, merged_at, parent, type_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repo_id, number) DO UPDATE SET " +
        "kind = excluded.kind, state = excluded.state, title = excluded.title, " +
        "author_id = excluded.author_id, involved = excluded.involved, updated_at = excluded.updated_at, " +
        "created_at = excluded.created_at, closed_at = excluded.closed_at, merged_at = excluded.merged_at, " +
        "comments = excluded.comments, pull = excluded.pull, waiting_key = excluded.waiting_key, " +
        "parent = excluded.parent, type_id = excluded.type_id, " +
        "waiting_since = CASE WHEN reviews.waiting_key IS excluded.waiting_key THEN reviews.waiting_since " +
        "ELSE excluded.waiting_since END " +
        "WHERE excluded.updated_at >= reviews.updated_at RETURNING rowid",
      e.repoId,
      e.number,
      e.kind,
      e.state,
      e.title,
      e.authorId,
      JSON.stringify(e.involved),
      e.updatedAt,
      e.comments,
      e.pull === null ? null : JSON.stringify({ ...e.pull, verdicts: [] }),
      waiting,
      at,
      e.createdAt,
      e.closedAt,
      e.mergedAt,
      e.parent,
      e.typeId,
    )
    .toArray()[0]?.rowid;
  // The index entry follows the row it indexes (an older delivery wrote nothing).
  if (row === undefined) return;
  // Its assignees and requested reviewers are its whole lists: what this entry says, replaced.
  sql.exec(
    "UPDATE review_people SET roles = roles & ? WHERE repo_id = ? AND number = ?",
    ~(ASSIGNED | REQUESTED),
    e.repoId,
    e.number,
  );
  addPeople(sql, e.repoId, e.number, e.assignees, ASSIGNED);
  addPeople(sql, e.repoId, e.number, e.requested, REQUESTED);
  sql.exec(
    "DELETE FROM review_people WHERE repo_id = ? AND number = ? AND roles = 0",
    e.repoId,
    e.number,
  );
  // Its labels are its live ones, replaced; a deleted label's row stays, as the Repo keeps it, for
  // a restore to show again.
  const labelIds = JSON.stringify(e.labelIds);
  sql.exec(
    "DELETE FROM review_labels WHERE repo_id = ? AND number = ? " +
      "AND label_id NOT IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM repo_labels l " +
      "WHERE l.repo_id = review_labels.repo_id AND l.label_id = review_labels.label_id AND l.deleted = 1)",
    e.repoId,
    e.number,
    labelIds,
  );
  sql.exec(
    "INSERT INTO review_labels (repo_id, number, label_id) SELECT ?, ?, value FROM json_each(?) " +
      "WHERE true ON CONFLICT DO NOTHING",
    e.repoId,
    e.number,
    labelIds,
  );
  // Its queue entry, as it stands: replaced, or gone.
  if (e.queue === null)
    sql.exec(
      "DELETE FROM review_queue WHERE repo_id = ? AND number = ?",
      e.repoId,
      e.number,
    );
  else
    sql.exec(
      "INSERT INTO review_queue (repo_id, number, base, seq, state, enqueued_at) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, number) DO UPDATE SET base = excluded.base, seq = excluded.seq, " +
        "state = excluded.state, enqueued_at = excluded.enqueued_at",
      e.repoId,
      e.number,
      e.queue.base,
      e.queue.seq,
      e.queue.state,
      e.queue.enqueuedAt,
    );
  sql.exec("DELETE FROM reviews_fts WHERE rowid = ?", row);
  sql.exec(
    "INSERT INTO reviews_fts (rowid, title, text) VALUES (?, ?, ?)",
    row,
    e.title,
    text,
  );
  // The verdicts that changed most recently; the rest are held from earlier entries.
  for (const v of e.pull?.verdicts ?? [])
    sql.exec(
      "INSERT INTO review_verdicts (repo_id, number, account_id, state, revision) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, number, account_id) DO UPDATE SET state = excluded.state, revision = excluded.revision",
      e.repoId,
      e.number,
      v.accountId,
      v.state,
      v.revision,
    );
}

function removeReview(sql: SqlStorage, repoId: number, number: number): void {
  for (const table of ["review_people", "review_labels", "review_queue"])
    sql.exec(
      "DELETE FROM " + table + " WHERE repo_id = ? AND number = ?",
      repoId,
      number,
    );
  sql.exec(
    "DELETE FROM review_verdicts WHERE repo_id = ? AND number = ?",
    repoId,
    number,
  );
  // The index entry first: its subquery reads the row about to go.
  sql.exec(
    "DELETE FROM reviews_fts WHERE rowid IN (SELECT rowid FROM reviews WHERE repo_id = ? AND number = ?)",
    repoId,
    number,
  );
  sql
    .exec(
      "DELETE FROM reviews WHERE repo_id = ? AND number = ? RETURNING number",
      repoId,
      number,
    )
    .toArray();
}

/** An entry's title and state as they stand; undefined for one that isn't here. One row. */
function selectTitle(
  sql: SqlStorage,
  repoId: number,
  number: number,
): { readonly title: string; readonly state: string } | undefined {
  return sql
    .exec<{ title: string; state: string }>(
      "SELECT title, state FROM reviews WHERE repo_id = ? AND number = ?",
      repoId,
      number,
    )
    .toArray()[0];
}

function removeRepoReviews(sql: SqlStorage, repoId: number): void {
  for (const table of [
    "review_people",
    "review_labels",
    "review_queue",
    "repo_labels",
  ])
    sql.exec("DELETE FROM " + table + " WHERE repo_id = ?", repoId);
  sql.exec("DELETE FROM review_verdicts WHERE repo_id = ?", repoId);
  sql.exec(
    "DELETE FROM reviews_fts WHERE rowid IN (SELECT rowid FROM reviews WHERE repo_id = ?)",
    repoId,
  );
  sql
    .exec("DELETE FROM reviews WHERE repo_id = ? RETURNING number", repoId)
    .toArray();
}

/** A review row with the reader's rank on its repository. */
type ReviewRow = {
  readonly repoId: number;
  readonly number: number;
  readonly kind: Reviews.Entry["kind"];
  readonly state: Reviews.Entry["state"];
  readonly title: string;
  readonly authorId: number;
  readonly involved: string;
  readonly updatedAt: number;
  readonly comments: number;
  readonly pull: string | null;
  /** Its live labels, as a JSON array of {name, color}, by name. */
  readonly labels: string;
  readonly createdAt: number;
  readonly closedAt: number | null;
  readonly mergedAt: number | null;
  /** Its queue entry's place (1 at the head), state and time; null when it isn't queued. */
  readonly queuePosition: number | null;
  readonly queueState: Reviews.Queue["state"] | null;
  readonly queuedAt: number | null;
  readonly rank: number;
  /** Since when a pull has waited on whom it waits on (0 for an issue). */
  readonly waitingSince: number;
  /** The reader's own verdict on it (review_verdicts), null for none. */
  readonly myState: Reviews.Verdict["state"] | null;
  readonly myRevision: number | null;
};

/**
 * Where a page resumes: past the last row's (key, repoId, number), its key the order's
 * (updatedAt newest first, or waitingSince oldest first).
 */
interface ReviewKeyset {
  readonly key: number;
  readonly repoId: number;
  readonly number: number;
}

/** A review list's order: newest update first, or the longest waiting first. */
type ReviewOrder = "updated" | "waiting";

/** What a review list keeps: its filters, as reviewsWhere writes them. */
interface ReviewFilters {
  readonly state: Reviews.Query["state"];
  readonly repoId: number | null;
  readonly kind: Reviews.Entry["kind"] | null;
  readonly authorId: number | null;
  readonly involvedId: number | null;
  /** Words every title must hold (matchOf's), or null: no search. */
  readonly match: string | null;
  /** A search's qualifiers. */
  readonly narrow: Reviews.Narrow;
  /**
   * The kinds the reader's token or grant doesn't open: left out but on a public repository. A
   * condition like the others, so the count and a search's words tell no more than the page.
   */
  readonly closed: readonly Reviews.Entry["kind"][];
}

/** A list's filters as SQL conditions on `reviews AS v`, and their arguments in order. */
/** An account in an entry's people with any of a mask's roles: binds the account, then the mask. */
const PERSON =
  "EXISTS (SELECT 1 FROM review_people p WHERE p.repo_id = v.repo_id AND p.number = v.number " +
  "AND p.account_id = ? AND p.roles & ? != 0)";

/** An entry's labels that aren't deleted, as `l`: the FROM and WHERE of a subquery on `v`. */
const LIVE_LABELS =
  "review_labels rl JOIN repo_labels l ON l.repo_id = rl.repo_id AND l.label_id = rl.label_id " +
  "WHERE rl.repo_id = v.repo_id AND rl.number = v.number AND l.deleted = 0";

function reviewsWhere(q: ReviewFilters): {
  readonly where: string[];
  readonly args: (number | string)[];
} {
  const where: string[] = [];
  const args: (number | string)[] = [];
  if (q.match !== null) {
    where.push(
      "v.rowid IN (SELECT rowid FROM reviews_fts WHERE reviews_fts MATCH ?)",
    );
    args.push(q.match);
  }
  if (q.state === "open") where.push("v.state = 'open'");
  if (q.state === "closed") where.push("v.state IN ('closed', 'merged')");
  if (q.repoId !== null) {
    where.push("v.repo_id = ?");
    args.push(q.repoId);
  }
  if (q.kind === "issue") where.push("v.kind = 'issue'");
  if (q.kind === "pull") where.push("v.kind = 'pull'");
  if (q.authorId !== null) {
    where.push("v.author_id = ?");
    args.push(q.authorId);
  }
  if (q.involvedId !== null) {
    where.push(PERSON);
    args.push(q.involvedId, ASSIGNED | REQUESTED);
  }
  if (q.closed.length > 0) {
    where.push(
      "(v.kind NOT IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM repos o " +
        "WHERE o.repo_id = v.repo_id AND o.visibility = 'public'))",
    );
    args.push(JSON.stringify(q.closed));
  }
  const n = q.narrow;
  if (n.authorId !== undefined) {
    where.push("v.author_id = ?");
    args.push(n.authorId);
  }
  if (n.involvedId !== undefined) {
    where.push(PERSON);
    args.push(n.involvedId, ASSIGNED);
  }
  if (n.noAssignee === true)
    where.push(
      "NOT EXISTS (SELECT 1 FROM review_people p WHERE p.repo_id = v.repo_id AND p.number = v.number AND p.roles & " +
        String(ASSIGNED) +
        " != 0)",
    );
  if (n.requestedId !== undefined) {
    where.push(PERSON);
    args.push(n.requestedId, REQUESTED);
  }
  if (n.mentionedId !== undefined) {
    where.push(PERSON);
    args.push(n.mentionedId, MENTIONED);
  }
  if (n.commenterId !== undefined) {
    where.push(PERSON);
    args.push(n.commenterId, COMMENTED);
  }
  if (n.involvesId !== undefined) {
    where.push("(v.author_id = ? OR " + PERSON + ")");
    args.push(
      n.involvesId,
      n.involvesId,
      ASSIGNED | REQUESTED | MENTIONED | COMMENTED,
    );
  }
  // One group's names in one bound argument: DO SQL takes at most 100 a statement.
  for (const group of n.labels ?? []) {
    where.push(
      "EXISTS (SELECT 1 FROM " +
        LIVE_LABELS +
        " AND l.name_lc IN (SELECT value FROM json_each(?)))",
    );
    args.push(JSON.stringify(group.map(labelKey)));
  }
  if (n.noLabel === true)
    where.push("NOT EXISTS (SELECT 1 FROM " + LIVE_LABELS + ")");
  if (n.parent !== undefined) {
    where.push("v.parent = ?");
    args.push(n.parent);
  }
  // The Tenant's own issue types name it: an organization's, as it names them now.
  if (n.type !== undefined) {
    where.push(
      "v.type_id IN (SELECT type_id FROM issue_types WHERE name = ? COLLATE NOCASE)",
    );
    args.push(n.type);
  }
  if (n.hasParent !== undefined)
    where.push(n.hasParent ? "v.parent IS NOT NULL" : "v.parent IS NULL");
  // A type its organization deleted is none, as the issue's own read has it.
  if (n.typed !== undefined)
    where.push(
      (n.typed ? "" : "NOT ") +
        "COALESCE(v.type_id IN (SELECT type_id FROM issue_types), 0)",
    );
  // A sub-issue is in its parent's repository (reviews_parent answers it).
  if (n.subIssues !== undefined)
    where.push(
      (n.subIssues ? "" : "NOT ") +
        "EXISTS (SELECT 1 FROM reviews c WHERE c.repo_id = v.repo_id AND c.parent = v.number)",
    );
  if (n.merged === true) where.push("v.state = 'merged'");
  if (n.merged === false) where.push("v.kind = 'pull' AND v.state = 'closed'");
  if (n.draft !== undefined)
    where.push(
      "v.kind = 'pull' AND json_extract(v.pull, '$.draft') = " +
        (n.draft ? "1" : "0"),
    );
  rangeWhere(where, args, "v.comments", n.comments);
  rangeWhere(where, args, "v.updated_at", n.updated);
  rangeWhere(where, args, "v.created_at", n.created);
  rangeWhere(where, args, "v.closed_at", n.closed);
  rangeWhere(where, args, "v.merged_at", n.mergedAt);
  // Archived repositories: out of a list spanning repositories unless asked for; one repository's
  // list keeps its own. One probe of the directory's row a candidate entry.
  const archived = n.archived ?? (q.repoId === null ? false : "any");
  if (archived !== "any")
    where.push(
      (archived ? "" : "NOT ") +
        "EXISTS (SELECT 1 FROM repos AS ar WHERE ar.repo_id = v.repo_id AND ar.archived = 1)",
    );
  return { where, args };
}

function rangeWhere(
  where: string[],
  args: (number | string)[],
  column: string,
  r: Reviews.Range | undefined,
): void {
  if (r === undefined) return;
  if (r.min !== null) {
    where.push(column + " >= ?");
    args.push(r.min);
  }
  if (r.max !== null) {
    where.push(column + " <= ?");
    args.push(r.max);
  }
}

/** A page of reviews, newest update first, filtered in SQL, each with the reader's rank. */
function reviewsPage(
  sql: SqlStorage,
  q: ReviewFilters & {
    /** The reader, whose own verdict each row carries; null: none. */
    readonly self: number | null;
    readonly after: ReviewKeyset | null;
    readonly order: ReviewOrder;
    readonly rank: ReachSql.RankSql;
    readonly limit: number;
  },
): ReviewRow[] {
  const { where, args } = reviewsWhere(q);
  const waiting = q.order === "waiting";
  if (q.after !== null) {
    where.push(
      waiting
        ? "(v.waiting_since, v.repo_id, v.number) > (?, ?, ?)"
        : "(v.updated_at, v.repo_id, v.number) < (?, ?, ?)",
    );
    args.push(q.after.key, q.after.repoId, q.after.number);
  }
  return sql
    .exec<ReviewRow>(
      "SELECT v.repo_id AS repoId, v.number, v.kind, v.state, v.title, v.author_id AS authorId, " +
        "v.involved, v.updated_at AS updatedAt, v.comments, v.pull, " +
        "(SELECT json_group_array(json_object('name', name, 'color', color)) FROM (SELECT l.name, l.color FROM " +
        LIVE_LABELS +
        " ORDER BY l.name_lc, l.label_id)) AS labels, v.created_at AS createdAt, v.closed_at AS closedAt, " +
        "v.merged_at AS mergedAt, q.state AS queueState, q.enqueued_at AS queuedAt, " +
        "CASE WHEN q.number IS NULL THEN NULL ELSE (SELECT COUNT(*) FROM review_queue a " +
        "WHERE a.repo_id = q.repo_id AND a.base = q.base AND a.seq <= q.seq) END AS queuePosition, COALESCE((SELECT " +
        q.rank.sql +
        " FROM repos AS r WHERE r.repo_id = v.repo_id), 0) AS rank, " +
        "v.waiting_since AS waitingSince, mv.state AS myState, mv.revision AS myRevision FROM reviews AS v " +
        "LEFT JOIN review_verdicts AS mv ON mv.repo_id = v.repo_id AND mv.number = v.number AND mv.account_id = ? " +
        "LEFT JOIN review_queue AS q ON q.repo_id = v.repo_id AND q.number = v.number" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        (waiting
          ? " ORDER BY v.waiting_since, v.repo_id, v.number LIMIT ?"
          : " ORDER BY v.updated_at DESC, v.repo_id DESC, v.number DESC LIMIT ?"),
      ...q.rank.args,
      q.self ?? 0,
      ...args,
      q.limit,
    )
    .toArray();
}

/**
 * How many entries match the filters on repositories the reader sees (rank above 0, and among
 * `granted` when an agent's grant limits them), counting at most `cap` + 1: past `cap` the count
 * stops, and the caller says "at least". One indexed read, bounded by the cap.
 */
function reviewsCount(
  sql: SqlStorage,
  q: ReviewFilters & {
    readonly rank: ReachSql.RankSql;
    readonly granted: readonly number[] | null;
    readonly cap: number;
  },
): number {
  const { where, args } = reviewsWhere(q);
  where.push(
    "COALESCE((SELECT " +
      q.rank.sql +
      " FROM repos AS r WHERE r.repo_id = v.repo_id), 0) > 0",
  );
  // One bound argument however many: DO SQL takes at most 100 a statement.
  if (q.granted !== null)
    where.push("v.repo_id IN (SELECT value FROM json_each(?))");
  const row = sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM reviews AS v WHERE " +
        where.join(" AND ") +
        " LIMIT ?)",
      ...args,
      ...q.rank.args,
      ...(q.granted === null ? [] : [JSON.stringify(q.granted)]),
      q.cap + 1,
    )
    .toArray()[0];
  return row?.n ?? 0;
}

/**
 * A search's words for MATCH, each quoted so FTS5's syntax in them is only text (at most
 * MAX_WORDS); null when there are none, so the list doesn't search.
 */
function matchOf(q: string): string | null {
  const words = q
    .split(/\s+/)
    .filter((w) => w !== "")
    .slice(0, MAX_WORDS)
    .map((w) => '"' + w.replace(/"/g, '""') + '"');
  return words.length === 0 ? null : words.join(" ");
}

const MAX_WORDS = 16;

/** Prune closed and merged entries last updated before `cutoff`, at most `limit`. How many went. */
function pruneClosed(sql: SqlStorage, cutoff: number, limit: number): number {
  // The same rows both times (ordered to the rowid), the index entries first.
  const chosen =
    "SELECT rowid FROM reviews WHERE updated_at < ? AND state IN ('closed', 'merged') " +
    "ORDER BY updated_at, rowid LIMIT ?";
  sql.exec(
    "DELETE FROM reviews_fts WHERE rowid IN (" + chosen + ")",
    cutoff,
    limit,
  );
  for (const table of [
    "review_verdicts",
    "review_people",
    "review_labels",
    "review_queue",
  ])
    sql.exec(
      "DELETE FROM " +
        table +
        " WHERE (repo_id, number) IN (SELECT repo_id, number FROM reviews WHERE rowid IN (" +
        chosen +
        "))",
      cutoff,
      limit,
    );
  return sql
    .exec(
      "DELETE FROM reviews WHERE rowid IN (" + chosen + ") RETURNING number",
      cutoff,
      limit,
    )
    .toArray().length;
}

/** Whether any closed or merged entry is held. */
function anyClosed(sql: SqlStorage): boolean {
  return (
    sql
      .exec("SELECT 1 FROM reviews WHERE state IN ('closed', 'merged') LIMIT 1")
      .toArray().length > 0
  );
}

export type { ReviewFilters, ReviewKeyset, ReviewOrder, ReviewRow };
export {
  addedPeople,
  putLabel,
  reviewsMigrations as migrations,
  anyClosed,
  matchOf,
  pruneClosed,
  reviewsCount,
  reviewsPage,
  selectTitle,
  upsertReview,
  removeReview,
  removeRepoReviews,
};
