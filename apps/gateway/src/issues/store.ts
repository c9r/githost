// Issue storage in the Repo DO: synchronous functions run inside the DO's transaction (one per
// request), so each change and its event commit together. Tables: ./schema.ts.
import type { SqlStorage } from "@cloudflare/workers-types";
import { forgetPull } from "../overlap/store";
import { withdrawReview } from "../repo/decisions";
import {
  type Ref,
  closingReferences,
  isLocal,
  MAX_REFS,
  references,
} from "./refs";
import type { Kind } from "../directory/directory";
import type { Actor } from "../repo";
import { turnAt } from "../pulls/turns";
import type { FacetChange } from "../events/emit";
import { type Choices, storedReach } from "./reach";

export interface Db {
  sql: SqlStorage;
  emit(
    a: Actor,
    type: string,
    data: Record<string, unknown>,
    at?: number,
  ): void;
}

/** Thrown inside a transaction to roll it back and answer with `status`. */
export class StoreError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    // Its name crosses a stub where its class doesn't: index.ts answers an escaped one by it.
    this.name = "StoreError";
  }
}
export const refuse = (status: number, message: string): never => {
  throw new StoreError(status, message);
};
export type Result<T> = { ok: T } | { error: string; status: number };

export const REACTIONS = [
  "+1",
  "-1",
  "laugh",
  "confused",
  "heart",
  "hooray",
  "rocket",
  "eyes",
] as const;
export type Reaction = (typeof REACTIONS)[number];

export type Who = { login: string; kind: Kind };

export type IssueRow = {
  number: number;
  /** 1 for a pull request (written only as 0 or 1, as is `locked`). */
  pull: 0 | 1;
  title: string;
  body: string;
  author: string;
  authorKind: Kind;
  /** Kept at write (collab/2): the author's account id, and a Bot author's owner. Null on older rows. */
  authorId: number | null;
  authorOwner: string | null;
  /** That owner's type (collab/3); null on older rows. */
  authorOwnerType?: "User" | "Bot" | "Organization" | null;
  state: "open" | "closed";
  stateReason: string | null;
  locked: 0 | 1;
  milestone: number | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  closedBy: string | null;
  closedByKind: Kind | null;
  /** Kept at close (collab/4): the closer's id, and a Bot closer's owner. Null on older rows. */
  closedById: number | null;
  closedByOwner: string | null;
  closedByOwnerType: "User" | "Bot" | "Organization" | null;
};
const ISSUE_COLS = `number, pull, title, body, author, author_kind AS authorKind, author_id AS authorId, author_owner AS authorOwner, author_owner_type AS authorOwnerType, state, state_reason AS stateReason, locked, milestone,
  created_at AS createdAt, updated_at AS updatedAt, closed_at AS closedAt, closed_by AS closedBy, closed_by_kind AS closedByKind,
  closed_by_id AS closedById, closed_by_owner AS closedByOwner, closed_by_owner_type AS closedByOwnerType`;

export type LabelRow = {
  id: number;
  name: string;
  color: string;
  description: string | null;
};
export type MilestoneRow = {
  number: number;
  title: string;
  description: string | null;
  state: "open" | "closed";
  dueOn: number | null;
  creator: string;
  creatorKind: Kind;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  openIssues: number;
  closedIssues: number;
};
const MILESTONE_COLS = `number, title, description, state, due_on AS dueOn, creator, creator_kind AS creatorKind, created_at AS createdAt,
  updated_at AS updatedAt, closed_at AS closedAt,
  (SELECT COUNT(*) FROM issues i WHERE i.milestone = m.number AND i.state = 'open') AS openIssues,
  (SELECT COUNT(*) FROM issues i WHERE i.milestone = m.number AND i.state = 'closed') AS closedIssues`;

export type ReactionCounts = Record<Reaction, number> & { total_count: number };

/** An issue (or a pull request's issue part) with everything its JSON needs. */
export type IssueData = IssueRow & {
  labels: LabelRow[];
  assignees: Who[];
  milestoneRow: MilestoneRow | null;
  comments: number;
  reactions: ReactionCounts;
  /** The pull part, for pull requests: the review state and merge time. */
  pr: { reviewState: string; mergedAt: number | null } | null;
};

export type CommentRow = {
  id: number;
  issue: number;
  author: string;
  authorKind: Kind;
  /** The author's account id and, for a Bot, its owner's login, kept at write (null on older rows). */
  authorId: number | null;
  authorOwner: string | null;
  /** That owner's type (collab/3); null on older rows. */
  authorOwnerType?: "User" | "Bot" | "Organization" | null;
  body: string;
  at: number;
  updatedAt: number | null;
  path: string | null;
  line: number | null;
  /** null on conversation comments, and on review comments from before sides were stored (read as RIGHT). */
  side: "LEFT" | "RIGHT" | null;
  startLine: number | null;
  startSide: "LEFT" | "RIGHT" | null;
  commitId: string | null;
  originalCommitId: string | null;
  originalLine: number | null;
  originalStartLine: number | null;
  inReplyTo: number | null;
  pullReview: number | null;
  revision: number;
  diffHunk: string | null;
  /** On a thread's root: when and by whom it was resolved (null: unresolved). */
  resolvedAt: number | null;
  resolvedBy: string | null;
  resolvedByKind: Kind | null;
  /** The thread's state, for any of its comments (the root's resolved_at). */
  threadResolvedAt: number | null;
  /** Its commenter's judged reach choices as stored, JSON (issues/reach.ts); null for none. */
  reach: string | null;
};
export const COMMENT_COLS = `id, review AS issue, author, author_kind AS authorKind, author_id AS authorId, author_owner AS authorOwner, author_owner_type AS authorOwnerType, body, at, updated_at AS updatedAt, path, line, side,
  start_line AS startLine, start_side AS startSide, commit_id AS commitId, original_commit_id AS originalCommitId,
  original_line AS originalLine, original_start_line AS originalStartLine, in_reply_to AS inReplyTo, pull_review AS pullReview, revision, diff_hunk AS diffHunk,
  resolved_at AS resolvedAt, resolved_by AS resolvedBy, resolved_by_kind AS resolvedByKind, reach,
  CASE WHEN in_reply_to IS NULL THEN resolved_at ELSE (SELECT t.resolved_at FROM comments t WHERE t.id = comments.in_reply_to) END AS threadResolvedAt`;
export type CommentData = CommentRow & { reactions: ReactionCounts };

/** `data` is JSON text (RPC can't carry `unknown`). */
export type IssueEventRow = {
  id: number;
  issue: number;
  event: string;
  actor: string;
  actorKind: Kind;
  /** The actor's id, and a Bot actor's owner, kept at write (authorCols); NULL on older rows. */
  actorId: number | null;
  actorOwner: string | null;
  actorOwnerType: "User" | "Bot" | "Organization" | null;
  at: number;
  data: string;
};

const json = (v: unknown) => JSON.stringify(v);

// ---- reads ----

export function issueRow(sql: SqlStorage, n: number): IssueRow | undefined {
  return sql
    .exec<IssueRow>(`SELECT ${ISSUE_COLS} FROM issues WHERE number = ?`, n)
    .toArray()[0];
}

export function mustIssue(sql: SqlStorage, n: number): IssueRow {
  return issueRow(sql, n) ?? refuse(404, "issue not found");
}

/** No reactions yet. */
export const noReactions = (): ReactionCounts => ({
  total_count: 0,
  "+1": 0,
  "-1": 0,
  laugh: 0,
  confused: 0,
  heart: 0,
  hooray: 0,
  rocket: 0,
  eyes: 0,
});

/** Each of `ids`' reaction counts, by id; an id without reactions isn't in the map. */
export function reactionCounts(
  sql: SqlStorage,
  subject: "issue" | "comment",
  ids: number[],
): Map<number, ReactionCounts> {
  const out = new Map<number, ReactionCounts>();
  if (ids.length === 0) return out;
  const rows = sql
    .exec<{ id: number; content: Reaction; n: number }>(
      "SELECT subject_id AS id, content, COUNT(*) AS n FROM reactions WHERE subject = ? AND subject_id IN (SELECT value FROM json_each(?)) GROUP BY subject_id, content",
      subject,
      json(ids),
    )
    .toArray();
  for (const r of rows) {
    const c = out.get(r.id) ?? noReactions();
    out.set(r.id, c);
    c[r.content] = r.n;
    c.total_count += r.n;
  }
  return out;
}

/** Batch-load what the issue JSON needs: a fixed number of queries per page. */
export function issueData(sql: SqlStorage, rows: IssueRow[]): IssueData[] {
  if (rows.length === 0) return [];
  const nums = json(rows.map((r) => r.number));
  const labels = sql
    .exec<LabelRow & { issue: number }>(
      "SELECT il.issue, l.id, l.name, l.color, l.description FROM issue_labels il JOIN labels l ON l.id = il.label WHERE il.issue IN (SELECT value FROM json_each(?)) ORDER BY l.name",
      nums,
    )
    .toArray();
  const assignees = sql
    .exec<{ issue: number; login: string; kind: Kind }>(
      "SELECT issue, login, kind FROM issue_assignees WHERE issue IN (SELECT value FROM json_each(?)) ORDER BY login",
      nums,
    )
    .toArray();
  const counts = sql
    .exec<{ issue: number; n: number }>(
      "SELECT review AS issue, COUNT(*) AS n FROM comments WHERE review IN (SELECT value FROM json_each(?)) AND path IS NULL GROUP BY review",
      nums,
    )
    .toArray();
  const prs = sql
    .exec<{ id: number; state: string; mergedAt: number | null }>(
      "SELECT r.id, r.state, CASE r.state WHEN 'merged' THEN i.closed_at END AS mergedAt FROM reviews r JOIN issues i ON i.number = r.id WHERE r.id IN (SELECT value FROM json_each(?))",
      nums,
    )
    .toArray();
  const msNums = [
    ...new Set(
      rows.map((r) => r.milestone).filter((m): m is number => m !== null),
    ),
  ];
  const ms =
    msNums.length > 0
      ? sql
          .exec<MilestoneRow>(
            `SELECT ${MILESTONE_COLS} FROM milestones m WHERE number IN (SELECT value FROM json_each(?))`,
            json(msNums),
          )
          .toArray()
      : [];
  const reactions = reactionCounts(
    sql,
    "issue",
    rows.map((r) => r.number),
  );
  return rows.map((r) => ({
    ...r,
    labels: labels
      .filter((l) => l.issue === r.number)
      .map(({ issue: _issue, ...l }) => l),
    assignees: assignees
      .filter((x) => x.issue === r.number)
      .map((x) => ({ login: x.login, kind: x.kind })),
    milestoneRow: ms.find((m) => m.number === r.milestone) ?? null,
    comments: counts.find((c) => c.issue === r.number)?.n ?? 0,
    reactions: reactions.get(r.number) ?? noReactions(),
    pr: pr(prs.find((p) => p.id === r.number)),
  }));
}

function pr(
  p: { state: string; mergedAt: number | null } | undefined,
): IssueData["pr"] {
  return p === undefined
    ? null
    : { reviewState: p.state, mergedAt: p.mergedAt };
}

export function getIssue(sql: SqlStorage, n: number): IssueData | undefined {
  const r = issueRow(sql, n);
  if (r === undefined) return undefined;
  const [d] = issueData(sql, [r]);
  if (d === undefined) throw new Error(`issueData gave nothing for issue ${n}`);
  return d;
}

export interface IssueQuery {
  state: "open" | "closed" | "all";
  // Absent filters are undefined: the route reads a missing or empty query parameter as unset.
  /** undefined: issues and pull requests (GitHub's /issues); true/false: only those. */
  pulls: boolean | undefined;
  labels: string[] | undefined;
  assignee: string | undefined; // login, "none" or "*"
  creator: string | undefined;
  mentioned: string | undefined;
  milestone: string | undefined; // number, "none" or "*"
  since: number | undefined;
  sort: "created" | "updated" | "comments";
  direction: "asc" | "desc";
  page: number;
  perPage: number;
}

/** One page, in SQL, plus the total for Link rel="last". */
export function listIssues(
  sql: SqlStorage,
  q: IssueQuery,
): { items: IssueData[]; total: number } {
  const { w, args, key } = issueFilter(q);
  const dir = q.direction === "asc" ? "ASC" : "DESC";
  const rows = sql
    .exec<IssueRow>(
      `SELECT ${ISSUE_COLS} FROM issues i ${w} ORDER BY ${key} ${dir}, i.number ${dir} LIMIT ? OFFSET ?`,
      ...args,
      q.perPage,
      (q.page - 1) * q.perPage,
    )
    .toArray();
  const total = sql
    .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM issues i ${w}`, ...args)
    .one().n;
  return { items: issueData(sql, rows), total };
}

/** The issues numbered `numbers`, with everything their JSON needs, in no particular order. */
export function issuesNumbered(
  sql: SqlStorage,
  numbers: number[],
): IssueData[] {
  return issueData(
    sql,
    sql
      .exec<IssueRow>(
        `SELECT ${ISSUE_COLS} FROM issues WHERE number IN (SELECT value FROM json_each(?))`,
        JSON.stringify(numbers),
      )
      .toArray(),
  );
}

/**
 * GET /issues' filter over `issues i` (its WHERE, or ""), what it binds, and its sort key: the
 * number, the last update, or the comment count.
 */
export function issueFilter(q: IssueQuery): {
  w: string;
  args: (string | number)[];
  key: string;
} {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.state !== "all") {
    where.push("i.state = ?");
    args.push(q.state);
  }
  if (q.pulls !== undefined) {
    where.push("i.pull = ?");
    args.push(q.pulls ? 1 : 0);
  }
  for (const l of q.labels ?? []) {
    where.push(
      "EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.id = il.label WHERE il.issue = i.number AND l.name = ?)",
    );
    args.push(l);
  }
  if (q.assignee === "none")
    where.push(
      "NOT EXISTS (SELECT 1 FROM issue_assignees a WHERE a.issue = i.number)",
    );
  else if (q.assignee === "*")
    where.push(
      "EXISTS (SELECT 1 FROM issue_assignees a WHERE a.issue = i.number)",
    );
  else if (q.assignee !== undefined) {
    where.push(
      "EXISTS (SELECT 1 FROM issue_assignees a WHERE a.issue = i.number AND lower(a.login) = ?)",
    );
    // Logins are case-insensitive, as GitHub's ?assignee= and ?creator= are.
    args.push(q.assignee.toLowerCase());
  }
  if (q.creator !== undefined) {
    where.push("lower(i.author) = ?");
    args.push(q.creator.toLowerCase());
  }
  if (q.mentioned !== undefined) {
    where.push("instr(lower(i.body), lower(?)) > 0");
    args.push(`@${q.mentioned}`);
  }
  if (q.milestone === "none") where.push("i.milestone IS NULL");
  else if (q.milestone === "*") where.push("i.milestone IS NOT NULL");
  else if (q.milestone !== undefined) {
    where.push("i.milestone = ?");
    args.push(Number(q.milestone));
  }
  if (q.since !== undefined) {
    where.push("i.updated_at >= ?");
    args.push(q.since);
  }
  const w = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const key =
    q.sort === "updated"
      ? "i.updated_at"
      : q.sort === "comments"
        ? "(SELECT COUNT(*) FROM comments c WHERE c.review = i.number AND c.path IS NULL)"
        : "i.number";
  return { w, args, key };
}

// ---- events ----

const MENTION = /(?:^|[^\w`])@([A-Za-z0-9][A-Za-z0-9._-]{0,99})/g;
export function mentions(text: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const [, login] of (text ?? "").matchAll(MENTION))
    if (login !== undefined) out.add(login.replace(/[._-]+$/, ""));
  return [...out];
}

/** `@org/team` mentions in text, as `org/slug` (lowercased; GitHub's org and team slug characters). */
const TEAM_MENTION =
  /(?:^|[^\w`])@([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})/g;
/** At most this many teams from one text: each expands to ≤50 members in the notify consumer. */
export const MAX_TEAM_MENTIONS = 10;
export function teamMentions(text: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const [, org, team] of (text ?? "").matchAll(TEAM_MENTION))
    if (org !== undefined && team !== undefined)
      out.add(`${org}/${team.replace(/[._-]+$/, "")}`.toLowerCase());
  return [...out].slice(0, MAX_TEAM_MENTIONS);
}
/** People mentioned in text: `@login`, but not the org half of an `@org/team`. */
export function peopleMentions(text: string | null | undefined): string[] {
  return mentions(
    (text ?? "").replace(TEAM_MENTION, (m) => m.slice(0, m.indexOf("@"))),
  );
}

type Reason =
  | "author"
  | "assign"
  | "comment"
  | "mention"
  | "review_requested"
  | "team_mention"
  | "state_change";

/**
 * Emit a GitHub-named event (`issues`, `pull_request`, `issue_comment`, …) with its `action`,
 * and record it on the issue's timeline, in the caller's transaction. `notify` follows the
 * platform model (projects/platform/MODEL.md §5): who should hear about it, and why.
 */
/**
 * GitHub's `pull_request` payload core, for consumers that read webhook shapes (ci trigger):
 * head.ref is the tracked branch, or pull/<n>/head (refs/pull/<n>/head) for a refs/for push; base.sha is the
 * target's tip when the head last changed; author_association as stored at open. From a fork, head.repo names it ({full_name, fork});
 * head.sha's objects are in this repository too (adopted), so CI can check it out here.
 */
function pullPayload(sql: SqlStorage, n: number) {
  const r = sql
    .exec<{
      head: string;
      head_ref: string | null;
      head_repo: string | null;
      head_gone: number | null;
      target: string;
      base: string | null;
      state: string;
      merged_oid: string | null;
      draft: number;
      author_association: string | null;
    }>(
      "SELECT head, head_ref, head_repo, head_gone, target, base, state, merged_oid, draft, author_association FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  if (r === undefined) return null;
  const short = (ref: string) => ref.replace(/^refs\/heads\//, "");
  return {
    number: n,
    state: r.state === "merged" || r.state === "closed" ? "closed" : "open",
    merged: r.state === "merged",
    merge_commit_sha: r.merged_oid,
    draft: r.draft === 1,
    // GitHub's, as stored when it opened (auth/can.ts association): display only, never a trust decision.
    author_association: r.author_association ?? "COLLABORATOR",
    head: {
      ref: r.head_ref === null ? `pull/${n}/head` : short(r.head_ref),
      sha: r.head,
      ...(r.head_repo === null
        ? {}
        : {
            repo:
              r.head_gone === null
                ? { full_name: r.head_repo, fork: true }
                : null,
          }),
    },
    base: { ref: short(r.target), sha: r.base },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** GitHub's `changes.<field>.from` on an edit, when it's a string. */
function changedFrom(changes: unknown, field: string): string | undefined {
  if (!isRecord(changes)) return undefined;
  const c = changes[field];
  return isRecord(c) && typeof c.from === "string" ? c.from : undefined;
}

/** FNV-1a, 32 bits, as hex: a short, stable stand-in for a long value in a facet. */
function digest(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * What an issue or pull request event changes of its subject's state, as facets in reason terms
 * (events/slots.ts): the comment count, a field, open or closed. Each facet comes with its value
 * before the event, so a change and its undoing net to nothing. Assignment and review requests
 * are the participant's own (`record`'s `mine`); an edited comment changes nothing by itself (a
 * mention in it does). Undefined: the event is news by itself (opened, reviewed, merged, …).
 */
function subjectState(
  sql: SqlStorage,
  issue: IssueRow,
  type: string,
  action: string,
  extra: Record<string, unknown>,
): FacetChange | undefined {
  const n = issue.number;
  // One count for conversation and review-thread comments alike, deliberately: a comment is a
  // comment to the recipient, and two facets would stop a post and its deletion netting out.
  if (type === "issue_comment" || type === "pull_request_review_comment") {
    if (action !== "created" && action !== "deleted")
      return { now: {}, was: {} };
    const c = sql
      .exec<{ c: number }>(
        "SELECT COUNT(*) AS c FROM comments WHERE review = ?",
        n,
      )
      .one().c;
    return {
      now: { comments: String(c) },
      was: { comments: String(action === "created" ? c - 1 : c + 1) },
    };
  }
  const labels = () =>
    sql
      .exec<{ name: string }>(
        "SELECT l.name FROM issue_labels il JOIN labels l ON l.id = il.label WHERE il.issue = ? ORDER BY l.name",
        n,
      )
      .toArray()
      .map((r) => r.name);
  const row = sql
    .exec<{
      title: string;
      body: string;
      state: string;
      milestone: number | null;
    }>("SELECT title, body, state, milestone FROM issues WHERE number = ?", n)
    .toArray()[0];
  if (row === undefined) return undefined;
  switch (action) {
    case "assigned":
    case "unassigned":
    case "review_requested":
    case "review_request_removed":
      return { now: {}, was: {} };
    case "edited": {
      const now: Record<string, string> = {};
      const was: Record<string, string> = {};
      const title = changedFrom(extra.changes, "title");
      if (title !== undefined) {
        now.title = digest(row.title);
        was.title = digest(title);
      }
      const body = changedFrom(extra.changes, "body");
      if (body !== undefined) {
        now.body = digest(row.body);
        was.body = digest(body);
      }
      return { now, was };
    }
    case "labeled":
    case "unlabeled": {
      const name = isRecord(extra.label) ? extra.label.name : undefined;
      const ls = labels();
      const before =
        typeof name !== "string"
          ? ls
          : action === "labeled"
            ? ls.filter((l) => l !== name)
            : [...ls, name].sort();
      return {
        now: { labels: JSON.stringify(ls) },
        was: { labels: JSON.stringify(before) },
      };
    }
    case "milestoned":
    case "demilestoned":
      // The caller passes the issue as it was before the milestone moved.
      return {
        now: { milestone: String(row.milestone ?? "") },
        was: { milestone: String(issue.milestone ?? "") },
      };
    case "closed":
    case "reopened":
      return {
        now: { state: row.state === "closed" ? "closed" : "open" },
        was: { state: action === "closed" ? "open" : "closed" },
      };
    default:
      return undefined;
  }
}

export function record(
  db: Db,
  a: Actor,
  issue: IssueRow,
  type: string,
  action: string,
  extra: Record<string, unknown>,
  now: number,
  opts: {
    timeline?: boolean | undefined;
    text?: string | undefined;
    reason?: Reason | undefined;
    also?: [string, Reason][] | undefined;
    self?: string | undefined;
    /** Participants' own state in the subject (events/slots.ts): an assignee's `assigned`. */
    mine?: [string, FacetChange][] | undefined;
    /** How each mentioned login hears it, as judged (issues/reach.ts), by lowercased login. */
    reach?: Choices | undefined;
  } = {},
): void {
  const participants = new Map<string, Reason>();
  participants.set(issue.author, "author");
  for (const r of db.sql.exec<{ login: string }>(
    "SELECT login FROM issue_assignees WHERE issue = ?",
    issue.number,
  ))
    participants.set(r.login, "assign");
  for (const m of peopleMentions(opts.text)) {
    participants.set(m, "mention");
    // Kept for involvement (search/involve.ts): everyone an item ever mentioned.
    db.sql.exec(
      "INSERT OR IGNORE INTO issue_mentions (issue, login) VALUES (?, ?)",
      issue.number,
      m,
    );
  }
  if (opts.reason !== undefined)
    for (const [k] of participants)
      if (participants.get(k) === "author") participants.set(k, opts.reason);
  for (const [login, reason] of opts.also ?? [])
    participants.set(login, reason);
  participants.delete(a.name);
  // A participant who is also the actor and must hear of it anyway (work handed back to them by
  // their own retiring of an agent: pulls/store.ts handBack).
  const selfReason =
    opts.self === a.name
      ? (opts.also?.find(([l]) => l === a.name)?.[1] ?? "assign")
      : undefined;
  if (selfReason !== undefined) participants.set(a.name, selfReason);
  // Teams last, as `org/slug`: the notify consumer expands them to their members (events/notify.ts),
  // and anyone already a participant keeps their own reason, as on GitHub.
  for (const t of teamMentions(opts.text))
    if (!participants.has(t)) participants.set(t, "team_mention");
  const state = subjectState(db.sql, issue, type, action, extra);
  const own =
    selfReason === undefined
      ? opts.mine?.find(([l]) => l === a.name)?.[1]
      : undefined;
  // Every attributed change to an issue or pull request moves its updated_at (search indexes by it).
  db.sql.exec(
    "UPDATE issues SET updated_at = MAX(updated_at, ?) WHERE number = ?",
    now,
    issue.number,
  );
  db.emit(
    a,
    type,
    {
      action,
      number: issue.number,
      title: issue.title,
      pull: issue.pull === 1,
      ...extra,
      ...(type === "pull_request"
        ? { pull_request: pullPayload(db.sql, issue.number) }
        : {}),
      notify: {
        subject: {
          type: issue.pull === 1 ? "PullRequest" : "Issue",
          number: issue.number,
          title: issue.title,
        },
        participants: [...participants].map(([login, reason]) => {
          const mine = opts.mine?.find(([l]) => l === login)?.[1];
          const reach = opts.reach?.[login.toLowerCase()];
          return {
            login,
            reason,
            ...(reach !== undefined ? { reach } : {}),
            ...(selfReason !== undefined && login === a.name
              ? { self: true }
              : {}),
            ...(mine !== undefined ? { state: mine } : {}),
          };
        }),
        ...(state !== undefined ? { state } : {}),
        // The actor's own facets (unassigning itself), for its look (events/slots.ts).
        ...(own !== undefined ? { look: own } : {}),
      },
    },
    now,
  );
  if (opts.timeline !== false)
    timeline(db, a, issue.number, action, extra, now);
}

/** Append to the issue's timeline only (no event). */
export function timeline(
  db: Db,
  a: Actor,
  n: number,
  event: string,
  data: Record<string, unknown>,
  now: number,
): void {
  db.sql.exec(
    "INSERT INTO issue_events (issue, event, actor, actor_kind, at, data, actor_id, actor_owner, actor_owner_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    n,
    event,
    a.name,
    a.kind,
    now,
    json(data),
    ...authorCols(a),
  );
}

const kindOf = (pull: 0 | 1) => (pull === 1 ? "pull_request" : "issues");

// ---- writes ----

/**
 * The author columns kept at write: author_id, author_owner and author_owner_type. An Actor's
 * optional owner fields may be absent or null; both are NULL here, and only an agent keeps them.
 */
export function authorCols(
  a: Actor,
): [id: number | null, owner: string | null, ownerType: string | null] {
  const owner = a.kind === "agent" ? (a.owner ?? null) : null;
  return [a.id ?? null, owner, owner === null ? null : (a.ownerType ?? null)];
}

/**
 * Who a Bot actor acts for (its owner) and its chain, kept with work it starts that runs later in
 * its name (auto-merge, a merge queue entry), so that work is credited as the act itself would be:
 * the ref log's `on_behalf_of`, events' and the timeline's `agent_owner`. Empty for a person.
 */
export type ActingFor = Pick<
  Actor,
  "owner" | "ownerId" | "ownerType" | "chain"
>;
export function actingFor(a: Actor): ActingFor {
  if (a.kind !== "agent" || a.owner === undefined || a.owner === null)
    return a.chain !== undefined && a.chain.length > 0
      ? { chain: a.chain }
      : {};
  return {
    owner: a.owner,
    ownerId: a.ownerId ?? null,
    ownerType: a.ownerType ?? null,
    ...(a.chain !== undefined && a.chain.length > 0 ? { chain: a.chain } : {}),
  };
}

/** The next number in the shared issue/pull request sequence: issue files' numbers too (file_numbers). */
export function nextNumber(sql: SqlStorage): number {
  return (
    (sql
      .exec<{ n: number | null }>(
        "SELECT MAX(n) AS n FROM (SELECT MAX(number) AS n FROM issues UNION ALL SELECT MAX(number) FROM file_numbers)",
      )
      .one().n ?? 0) + 1
  );
}

export function insertIssue(
  db: Db,
  a: Actor,
  p: { title: string; body: string; pull: boolean; milestone?: number | null },
  now: number,
): number {
  const n = nextNumber(db.sql);
  db.sql.exec(
    "INSERT INTO issues (number, pull, title, body, author, author_kind, author_id, author_owner, author_owner_type, state, milestone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)",
    n,
    p.pull ? 1 : 0,
    p.title,
    p.body,
    a.name,
    a.kind,
    ...authorCols(a),
    p.milestone ?? null,
    now,
    now,
  );
  return n;
}

function labelIds(
  sql: SqlStorage,
  names: string[],
  create: boolean,
  now: number,
): LabelRow[] {
  const out: LabelRow[] = [];
  for (const name of names) {
    let l = sql
      .exec<LabelRow>(
        "SELECT id, name, color, description FROM labels WHERE name = ?",
        name,
      )
      .toArray()[0];
    if (l === undefined && create) {
      sql.exec(
        "INSERT INTO labels (name, color, created_at) VALUES (?, 'ededed', ?)",
        name,
        now,
      );
      l = sql
        .exec<LabelRow>(
          "SELECT id, name, color, description FROM labels WHERE name = ?",
          name,
        )
        .one();
    }
    const label = l ?? refuse(422, `label ${name} does not exist`);
    if (!out.some((x) => x.id === label.id)) out.push(label);
  }
  return out;
}

function touch(sql: SqlStorage, n: number, now: number): void {
  sql.exec("UPDATE issues SET updated_at = ? WHERE number = ?", now, n);
  sql.exec(
    "UPDATE reviews SET updated_at = ?, dirty = dirty + 1 WHERE id = ?",
    now,
    n,
  );
}

/** Add labels (creating unknown names, as GitHub does), or replace the set (`set`). */
/** Labels one issue or pull request carries at once; a change that would pass it is refused. */
export const MAX_ISSUE_LABELS = 100;

const tooManyLabels = `an issue or pull request has at most ${MAX_ISSUE_LABELS} labels`;

export function labelIssue(
  db: Db,
  a: Actor,
  n: number,
  names: string[],
  mode: "add" | "set" | "remove",
  now: number,
): void {
  const issue = mustIssue(db.sql, n);
  // Checked before any label is made: a list past the cap is refused whole.
  if (mode !== "remove" && new Set(names).size > MAX_ISSUE_LABELS)
    refuse(422, tooManyLabels);
  const want =
    mode === "remove"
      ? labelIds(db.sql, names, false, now)
      : labelIds(db.sql, names, true, now);
  const have = db.sql
    .exec<LabelRow>(
      "SELECT l.id, l.name, l.color, l.description FROM issue_labels il JOIN labels l ON l.id = il.label WHERE il.issue = ?",
      n,
    )
    .toArray();
  const add =
    mode === "remove"
      ? []
      : want.filter((l) => !have.some((h) => h.id === l.id));
  const drop =
    mode === "remove"
      ? want.filter((l) => have.some((h) => h.id === l.id))
      : mode === "set"
        ? have.filter((h) => !want.some((l) => l.id === h.id))
        : [];
  if (mode === "remove" && drop.length === 0)
    refuse(404, "label not on this issue");
  if (have.length + add.length - drop.length > MAX_ISSUE_LABELS)
    refuse(422, tooManyLabels);
  for (const l of add) {
    db.sql.exec(
      "INSERT OR IGNORE INTO issue_labels (issue, label) VALUES (?, ?)",
      n,
      l.id,
    );
    record(
      db,
      a,
      issue,
      kindOf(issue.pull),
      "labeled",
      { label: { name: l.name, color: l.color } },
      now,
    );
  }
  for (const l of drop) {
    db.sql.exec(
      "DELETE FROM issue_labels WHERE issue = ? AND label = ?",
      n,
      l.id,
    );
    record(
      db,
      a,
      issue,
      kindOf(issue.pull),
      "unlabeled",
      { label: { name: l.name, color: l.color } },
      now,
    );
  }
  if (add.length > 0 || drop.length > 0) touch(db.sql, n, now);
}

/** Assignees are logins the caller vouches for (the handler checks they can read the repo). */
export function assignIssue(
  db: Db,
  a: Actor,
  n: number,
  who: Who[],
  mode: "add" | "set" | "remove",
  now: number,
  ctx: { extra?: Record<string, unknown>; self?: string } = {},
): void {
  const issue = mustIssue(db.sql, n);
  const have = db.sql
    .exec<{ login: string; kind: Kind }>(
      "SELECT login, kind FROM issue_assignees WHERE issue = ?",
      n,
    )
    .toArray();
  // Logins are case-insensitive: a removal names an assignee as the caller typed it, and drops
  // the row as stored.
  const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
  const add =
    mode === "remove"
      ? []
      : who.filter((w) => !have.some((h) => same(h.login, w.login)));
  const drop =
    mode === "remove"
      ? have.filter((h) => who.some((w) => same(w.login, h.login)))
      : mode === "set"
        ? have.filter((h) => !who.some((w) => same(w.login, h.login)))
        : [];
  if (have.length - drop.length + add.length > 10)
    refuse(422, "at most 10 assignees");
  for (const w of drop) {
    db.sql.exec(
      "DELETE FROM issue_assignees WHERE issue = ? AND login = ?",
      n,
      w.login,
    );
    record(
      db,
      a,
      issue,
      kindOf(issue.pull),
      "unassigned",
      { assignee: w.login, assignee_kind: w.kind, ...ctx.extra },
      now,
      {
        // Told too, so assigned-then-unassigned nets to nothing (events/slots.ts).
        also: [[w.login, "assign"]],
        mine: [[w.login, { now: { assigned: "0" }, was: { assigned: "1" } }]],
      },
    );
  }
  for (const w of add) {
    db.sql.exec(
      "INSERT INTO issue_assignees (issue, login, kind) VALUES (?, ?, ?)",
      n,
      w.login,
      w.kind,
    );
    record(
      db,
      a,
      issue,
      kindOf(issue.pull),
      "assigned",
      { assignee: w.login, assignee_kind: w.kind, ...ctx.extra },
      now,
      {
        reason: "assign",
        mine: [[w.login, { now: { assigned: "1" }, was: { assigned: "0" } }]],
        ...(ctx.self === w.login
          ? { self: w.login, also: [[w.login, "assign"]] }
          : {}),
      },
    );
  }
  if (add.length > 0 || drop.length > 0) touch(db.sql, n, now);
}

export function createIssue(
  db: Db,
  a: Actor,
  p: {
    title: string;
    body: string;
    /** None: empty. */
    labels: string[];
    assignees: Who[];
    milestone: number | null;
  },
  now: number,
): number {
  if (
    p.milestone !== null &&
    db.sql
      .exec("SELECT 1 FROM milestones WHERE number = ?", p.milestone)
      .toArray().length === 0
  )
    refuse(422, "milestone does not exist");
  const n = insertIssue(
    db,
    a,
    { title: p.title, body: p.body, pull: false, milestone: p.milestone },
    now,
  );
  record(db, a, mustIssue(db.sql, n), "issues", "opened", {}, now, {
    text: p.body,
  });
  crossReference(db, a, mustIssue(db.sql, n), p.body, now);
  if (p.labels.length > 0) labelIssue(db, a, n, p.labels, "add", now);
  if (p.assignees.length > 0) assignIssue(db, a, n, p.assignees, "add", now);
  return n;
}

/**
 * The most open pull requests that track one branch of this repository (one per base): a push to
 * it gives each its new head (pulls/store.ts trackBranch), all of them in that push. Opening or
 * reopening one past it is refused.
 */
export const MAX_TRACKING = 100;

/** Refuse (422) one more open pull request tracking branch `headRef` here when MAX_TRACKING already do. */
export function refuseTrackingPast(sql: SqlStorage, headRef: string): void {
  const n = sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM reviews r JOIN issues i ON i.number = r.id WHERE r.head_ref = ? AND r.head_repo IS NULL AND i.state = 'open'",
      headRef,
    )
    .one().n;
  if (n >= MAX_TRACKING)
    refuse(
      422,
      `at most ${MAX_TRACKING} open pull requests from ${headRef.replace(/^refs\/heads\//, "")}; close some first`,
    );
}

/** Close or reopen; a pull request's review state follows (a merged one stays closed). */
export function setState(
  db: Db,
  a: Actor,
  issue: IssueRow,
  state: "open" | "closed",
  reason: string | null,
  now: number,
  extra: Record<string, unknown> = {},
): void {
  if (issue.state === state) {
    if (state === "closed" && reason !== null && reason !== issue.stateReason)
      db.sql.exec(
        "UPDATE issues SET state_reason = ? WHERE number = ?",
        reason,
        issue.number,
      );
    return;
  }
  if (issue.pull === 1) {
    const r = db.sql
      .exec<{
        state: string;
        head_ref: string | null;
        head_repo: string | null;
      }>(
        "SELECT state, head_ref, head_repo FROM reviews WHERE id = ?",
        issue.number,
      )
      .toArray()[0];
    if (r?.state === "merged")
      refuse(422, "a merged pull request cannot be reopened");
    if (
      state === "open" &&
      r !== undefined &&
      r.head_ref !== null &&
      r.head_repo === null
    )
      refuseTrackingPast(db.sql, r.head_ref);
    db.sql.exec(
      "UPDATE reviews SET state = ?, updated_at = ?, dirty = dirty + 1 WHERE id = ?",
      state === "closed" ? "closed" : "open",
      now,
      issue.number,
    );
    // Closing ends auto-merge (pulls/automerge.ts; the pulls route records why first).
    if (state === "closed")
      db.sql.exec(
        "UPDATE reviews SET auto_merge = NULL, auto_merge_due = NULL WHERE id = ?",
        issue.number,
      );
    // A closed pull request is no longer active work: its overlap rows go (overlap/store.ts).
    if (state === "closed") forgetPull(db.sql, issue.number);
  }
  // Closing withdraws its open decisions (repo/decisions.ts), each with a taken_back event.
  if (state === "closed") withdrawReview(db, a, issue.number, null, now);
  if (state === "closed")
    db.sql.exec(
      "UPDATE issues SET state = 'closed', state_reason = ?, closed_at = ?, closed_by = ?, closed_by_kind = ?, updated_at = ?, closed_by_id = ?, closed_by_owner = ?, closed_by_owner_type = ? WHERE number = ?",
      issue.pull === 1 ? null : (reason ?? "completed"),
      now,
      a.name,
      a.kind,
      now,
      ...authorCols(a),
      issue.number,
    );
  else
    db.sql.exec(
      "UPDATE issues SET state = 'open', state_reason = ?, closed_at = NULL, closed_by = NULL, closed_by_kind = NULL, closed_by_id = NULL, closed_by_owner = NULL, closed_by_owner_type = NULL, updated_at = ? WHERE number = ?",
      issue.pull === 1 ? null : "reopened",
      now,
      issue.number,
    );
  record(
    db,
    a,
    issue,
    kindOf(issue.pull),
    state === "closed" ? "closed" : "reopened",
    issue.pull === 1
      ? { merged: false, ...extra }
      : { state_reason: reason, ...extra },
    now,
    {
      reason: "state_change",
    },
  );
}

export interface IssuePatch {
  title?: string;
  body?: string;
  state?: "open" | "closed";
  stateReason?: string | null;
  labels?: string[];
  assignees?: Who[];
  milestone?: number | null;
}

export function updateIssue(
  db: Db,
  a: Actor,
  n: number,
  p: IssuePatch,
  now: number,
): void {
  let issue = mustIssue(db.sql, n);
  // The new title and body, where they change.
  const title =
    p.title !== undefined && p.title !== issue.title ? p.title : undefined;
  const body =
    p.body !== undefined && p.body !== issue.body ? p.body : undefined;
  const changes: { title?: { from: string }; body?: { from: string } } = {
    ...(title === undefined ? {} : { title: { from: issue.title } }),
    ...(body === undefined ? {} : { body: { from: issue.body } }),
  };
  if (title !== undefined || body !== undefined) {
    db.sql.exec(
      "UPDATE issues SET title = ?, body = ?, updated_at = ? WHERE number = ?",
      p.title ?? issue.title,
      p.body ?? issue.body,
      now,
      n,
    );
    if (issue.pull === 1)
      db.sql.exec(
        "UPDATE reviews SET title = ?, description = ?, updated_at = ?, dirty = dirty + 1 WHERE id = ?",
        p.title ?? issue.title,
        p.body ?? issue.body,
        now,
        n,
      );
    issue = mustIssue(db.sql, n);
    record(db, a, issue, kindOf(issue.pull), "edited", { changes }, now, {
      timeline: title !== undefined,
      text: body,
    });
    if (body !== undefined)
      crossReference(db, a, mustIssue(db.sql, n), body, now);
  }
  if (p.milestone !== undefined && p.milestone !== issue.milestone) {
    if (
      p.milestone !== null &&
      db.sql
        .exec("SELECT 1 FROM milestones WHERE number = ?", p.milestone)
        .toArray().length === 0
    )
      refuse(422, "milestone does not exist");
    db.sql.exec(
      "UPDATE issues SET milestone = ?, updated_at = ? WHERE number = ?",
      p.milestone,
      now,
      n,
    );
    record(
      db,
      a,
      issue,
      kindOf(issue.pull),
      p.milestone === null ? "demilestoned" : "milestoned",
      { milestone: p.milestone ?? issue.milestone },
      now,
    );
    issue = mustIssue(db.sql, n);
  }
  if (p.labels !== undefined) labelIssue(db, a, n, p.labels, "set", now);
  if (p.assignees !== undefined) assignIssue(db, a, n, p.assignees, "set", now);
  if (p.state !== undefined)
    setState(db, a, mustIssue(db.sql, n), p.state, p.stateReason ?? null, now);
  else if (
    p.stateReason !== undefined &&
    issue.state === "closed" &&
    issue.pull === 0
  )
    db.sql.exec(
      "UPDATE issues SET state_reason = ? WHERE number = ?",
      p.stateReason,
      n,
    );
}

export function setLock(
  db: Db,
  a: Actor,
  n: number,
  locked: boolean,
  reason: string | null,
  now: number,
): void {
  const issue = mustIssue(db.sql, n);
  if ((issue.locked === 1) === locked) return;
  db.sql.exec(
    "UPDATE issues SET locked = ?, updated_at = ? WHERE number = ?",
    locked ? 1 : 0,
    now,
    n,
  );
  record(
    db,
    a,
    issue,
    kindOf(issue.pull),
    locked ? "locked" : "unlocked",
    { lock_reason: reason },
    now,
  );
}

// ---- comments ----

export function commentRows(
  sql: SqlStorage,
  where: string,
  args: (string | number)[],
  limit: number,
  offset: number,
): CommentData[] {
  const rows = sql
    .exec<CommentRow>(
      `SELECT ${COMMENT_COLS} FROM comments WHERE ${where} ORDER BY id LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset,
    )
    .toArray();
  const r = reactionCounts(
    sql,
    "comment",
    rows.map((c) => c.id),
  );
  return rows.map((c) => ({ ...c, reactions: r.get(c.id) ?? noReactions() }));
}

export function commentById(
  sql: SqlStorage,
  id: number,
): CommentData | undefined {
  return commentRows(sql, "id = ?", [id], 1, 0)[0];
}

export function issueComments(
  sql: SqlStorage,
  n: number | null,
  since: number | undefined,
  page: number,
  perPage: number,
): { items: CommentData[]; total: number } {
  const where = ["path IS NULL"];
  const args: number[] = [];
  if (n !== null) {
    where.push("review = ?");
    args.push(n);
  }
  if (since !== undefined) {
    where.push("COALESCE(updated_at, at) >= ?");
    args.push(since);
  }
  const w = where.join(" AND ");
  return {
    items: commentRows(sql, w, args, perPage, (page - 1) * perPage),
    total: sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM comments WHERE ${w}`,
        ...args,
      )
      .one().n,
  };
}

/** An issue comment (also how a pull request's conversation is commented on). */
export function addComment(
  db: Db,
  a: Actor,
  n: number,
  body: string,
  now: number,
  /** How each mentioned agent hears it, judged (issues/reach.ts judgeReach). */
  reach: Choices = {},
): number {
  const issue = mustIssue(db.sql, n);
  if (issue.locked === 1) refuse(403, "issue is locked");
  const revision =
    issue.pull === 1
      ? (db.sql
          .exec<{ revision: number }>(
            "SELECT revision FROM reviews WHERE id = ?",
            n,
          )
          .toArray()[0]?.revision ?? 0)
      : 0;
  db.sql.exec(
    "INSERT INTO comments (review, author, author_kind, author_id, author_owner, author_owner_type, body, path, line, revision, at, reach) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)",
    n,
    a.name,
    a.kind,
    ...authorCols(a),
    body,
    revision,
    issue.pull === 1 ? turnAt(db.sql, n, now) : now,
    storedReach(reach),
  );
  const id = db.sql
    .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
    .one().id;
  touch(db.sql, n, now);
  record(db, a, issue, "issue_comment", "created", { comment: id, body }, now, {
    timeline: false,
    text: body,
    reason: "comment",
    reach,
  });
  crossReference(db, a, issue, body, now);
  return id;
}

export function editComment(
  db: Db,
  a: Actor,
  id: number,
  body: string,
  now: number,
): void {
  const c = commentById(db.sql, id) ?? refuse(404, "comment not found");
  db.sql.exec(
    // After it was written, though the clock isn't (turnAt may stamp a turn ahead of it): an
    // edit always reads as one (updated_at > at).
    "UPDATE comments SET body = ?, updated_at = MAX(?, at + 1) WHERE id = ?",
    body,
    now,
    id,
  );
  const issue = mustIssue(db.sql, c.issue);
  record(
    db,
    a,
    issue,
    c.path === null ? "issue_comment" : "pull_request_review_comment",
    "edited",
    { comment: id, body, changes: { body: { from: c.body } } },
    now,
    {
      timeline: false,
    },
  );
}

export function deleteComment(db: Db, a: Actor, id: number, now: number): void {
  const c = commentById(db.sql, id) ?? refuse(404, "comment not found");
  db.sql.exec("DELETE FROM comments WHERE id = ?", id);
  db.sql.exec(
    "DELETE FROM reactions WHERE subject = 'comment' AND subject_id = ?",
    id,
  );
  record(
    db,
    a,
    mustIssue(db.sql, c.issue),
    c.path === null ? "issue_comment" : "pull_request_review_comment",
    "deleted",
    { comment: id, removed: c },
    now,
    { timeline: false },
  );
}

// ---- reactions ----

export function react(
  db: Db,
  a: Actor,
  subject: "issue" | "comment",
  id: number,
  content: Reaction,
  now: number,
): { id: number; created: boolean } {
  const issueN =
    subject === "issue"
      ? id
      : (commentById(db.sql, id) ?? refuse(404, "comment not found")).issue;
  const issue = mustIssue(db.sql, issueN);
  const existing = db.sql
    .exec<{ id: number }>(
      "SELECT id FROM reactions WHERE subject = ? AND subject_id = ? AND user = ? AND content = ?",
      subject,
      id,
      a.name,
      content,
    )
    .toArray()[0];
  if (existing !== undefined) return { id: existing.id, created: false };
  db.sql.exec(
    "INSERT INTO reactions (subject, subject_id, user, user_kind, content, at) VALUES (?, ?, ?, ?, ?, ?)",
    subject,
    id,
    a.name,
    a.kind,
    content,
    now,
  );
  const rid = db.sql
    .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
    .one().id;
  record(
    db,
    a,
    issue,
    "reaction",
    "created",
    { subject, subject_id: id, content, reaction: rid },
    now,
    { timeline: false },
  );
  return { id: rid, created: true };
}

export function unreact(
  db: Db,
  a: Actor,
  subject: "issue" | "comment",
  id: number,
  reaction: number,
  admin: boolean,
  now: number,
): void {
  const r =
    db.sql
      .exec<{ user: string; content: string }>(
        "SELECT user, content FROM reactions WHERE id = ? AND subject = ? AND subject_id = ?",
        reaction,
        subject,
        id,
      )
      .toArray()[0] ?? refuse(404, "reaction not found");
  if (r.user !== a.name && !admin) refuse(403, "only the reaction's author");
  db.sql.exec("DELETE FROM reactions WHERE id = ?", reaction);
  const issueN =
    subject === "issue" ? id : (commentById(db.sql, id)?.issue ?? 0);
  const issue = issueRow(db.sql, issueN);
  if (issue !== undefined)
    record(
      db,
      a,
      issue,
      "reaction",
      "deleted",
      { subject, subject_id: id, content: r.content, reaction },
      now,
      { timeline: false },
    );
}

export type ReactionRow = {
  id: number;
  user: string;
  userKind: Kind;
  content: Reaction;
  at: number;
};
export function reactions(
  sql: SqlStorage,
  subject: "issue" | "comment",
  id: number,
  content: string | undefined,
  page: number,
  perPage: number,
) {
  const w = `subject = ? AND subject_id = ?${content === undefined ? "" : " AND content = ?"}`;
  const args: (string | number)[] = [
    subject,
    id,
    ...(content === undefined ? [] : [content]),
  ];
  return {
    items: sql
      .exec<ReactionRow>(
        `SELECT id, user, user_kind AS userKind, content, at FROM reactions WHERE ${w} ORDER BY id LIMIT ? OFFSET ?`,
        ...args,
        perPage,
        (page - 1) * perPage,
      )
      .toArray(),
    total: sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM reactions WHERE ${w}`,
        ...args,
      )
      .one().n,
  };
}

// ---- labels ----

/** A LIKE pattern matching `q` anywhere, its wildcards escaped (with ESCAPE '\\'). */
export const likeAnywhere = (q: string) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

/** A page of labels by name; `q` (ours): only names containing it, ignoring case. */
export function labels(sql: SqlStorage, page: number, perPage: number, q = "") {
  const w = q === "" ? "" : "WHERE name LIKE ? ESCAPE '\\'";
  const args = q === "" ? [] : [likeAnywhere(q)];
  return {
    items: sql
      .exec<LabelRow>(
        `SELECT id, name, color, description FROM labels ${w} ORDER BY name LIMIT ? OFFSET ?`,
        ...args,
        perPage,
        (page - 1) * perPage,
      )
      .toArray(),
    total: sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM labels ${w}`, ...args)
      .one().n,
  };
}

export function label(sql: SqlStorage, name: string): LabelRow | undefined {
  return sql
    .exec<LabelRow>(
      "SELECT id, name, color, description FROM labels WHERE name = ?",
      name,
    )
    .toArray()[0];
}

const COLOR = /^[0-9a-fA-F]{6}$/;
export function saveLabel(
  db: Db,
  a: Actor,
  old: string | null,
  p: {
    name?: string | undefined;
    color?: string | undefined;
    description?: string | null | undefined;
  },
  now: number,
): LabelRow {
  const color = p.color?.replace(/^#/, "");
  if (color !== undefined && !COLOR.test(color))
    refuse(422, "color must be 6 hex digits");
  const cur =
    old === null
      ? undefined
      : (label(db.sql, old) ?? refuse(404, "label not found"));
  const name = p.name ?? cur?.name ?? refuse(422, "name is required");
  const clash = label(db.sql, name);
  if (clash !== undefined && clash.id !== cur?.id)
    refuse(422, "label already exists");
  if (cur !== undefined)
    db.sql.exec(
      "UPDATE labels SET name = ?, color = ?, description = ? WHERE id = ?",
      name,
      color?.toLowerCase() ?? cur.color,
      p.description === undefined ? cur.description : p.description,
      cur.id,
    );
  else
    db.sql.exec(
      "INSERT INTO labels (name, color, description, created_at) VALUES (?, ?, ?, ?)",
      name,
      color?.toLowerCase() ?? "ededed",
      p.description ?? null,
      now,
    );
  const out = label(db.sql, name) ?? refuse(404, "label not found");
  db.emit(
    a,
    "label",
    { action: cur === undefined ? "created" : "edited", label: out },
    now,
  );
  return out;
}

export function deleteLabel(db: Db, a: Actor, name: string, now: number): void {
  const l = label(db.sql, name) ?? refuse(404, "label not found");
  db.sql.exec("DELETE FROM issue_labels WHERE label = ?", l.id);
  db.sql.exec("DELETE FROM labels WHERE id = ?", l.id);
  db.emit(a, "label", { action: "deleted", label: l }, now);
}

// ---- milestones ----

export function milestones(
  sql: SqlStorage,
  state: string,
  sort: string,
  direction: string,
  page: number,
  perPage: number,
  q = "",
) {
  const conds = [
    ...(state === "all" ? [] : ["state = ?"]),
    ...(q === "" ? [] : ["title LIKE ? ESCAPE '\\'"]),
  ];
  const w = conds.length === 0 ? "" : `WHERE ${conds.join(" AND ")}`;
  const args = [
    ...(state === "all" ? [] : [state]),
    ...(q === "" ? [] : [likeAnywhere(q)]),
  ];
  const key =
    sort === "completeness"
      ? "(closedIssues * 1.0 / MAX(1, openIssues + closedIssues))"
      : "COALESCE(due_on, 9e15)";
  const dir = direction === "desc" ? "DESC" : "ASC";
  return {
    items: sql
      .exec<MilestoneRow>(
        `SELECT ${MILESTONE_COLS} FROM milestones m ${w} ORDER BY ${key} ${dir}, number ${dir} LIMIT ? OFFSET ?`,
        ...args,
        perPage,
        (page - 1) * perPage,
      )
      .toArray(),
    total: sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM milestones ${w}`, ...args)
      .one().n,
  };
}

export function milestone(
  sql: SqlStorage,
  n: number,
): MilestoneRow | undefined {
  return sql
    .exec<MilestoneRow>(
      `SELECT ${MILESTONE_COLS} FROM milestones m WHERE number = ?`,
      n,
    )
    .toArray()[0];
}

export function saveMilestone(
  db: Db,
  a: Actor,
  n: number | null,
  p: {
    title?: string | undefined;
    description?: string | null | undefined;
    state?: "open" | "closed" | undefined;
    dueOn?: number | null | undefined;
  },
  now: number,
): MilestoneRow {
  const cur =
    n === null
      ? undefined
      : (milestone(db.sql, n) ?? refuse(404, "milestone not found"));
  const title = p.title ?? cur?.title ?? refuse(422, "title is required");
  const clash = db.sql
    .exec<{ number: number }>(
      "SELECT number FROM milestones WHERE title = ?",
      title,
    )
    .toArray()[0];
  if (clash !== undefined && clash.number !== cur?.number)
    refuse(422, "milestone already exists");
  const state = p.state ?? cur?.state ?? "open";
  if (cur !== undefined) {
    db.sql.exec(
      "UPDATE milestones SET title = ?, description = ?, state = ?, due_on = ?, updated_at = ?, closed_at = ? WHERE number = ?",
      title,
      p.description === undefined ? cur.description : p.description,
      state,
      p.dueOn === undefined ? cur.dueOn : p.dueOn,
      now,
      state === "closed" ? (cur.closedAt ?? now) : null,
      cur.number,
    );
  } else {
    db.sql.exec(
      "INSERT INTO milestones (title, description, state, due_on, creator, creator_kind, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      title,
      p.description ?? null,
      state,
      p.dueOn ?? null,
      a.name,
      a.kind,
      now,
      now,
      state === "closed" ? now : null,
    );
  }
  const num =
    cur?.number ??
    db.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id;
  const out = milestone(db.sql, num) ?? refuse(404, "milestone not found");
  db.emit(
    a,
    "milestone",
    {
      action:
        cur === undefined
          ? "created"
          : p.state !== undefined && p.state !== cur.state
            ? p.state === "closed"
              ? "closed"
              : "opened"
            : "edited",
      milestone: { number: num, title },
    },
    now,
  );
  return out;
}

export function deleteMilestone(
  db: Db,
  a: Actor,
  n: number,
  now: number,
): void {
  const m = milestone(db.sql, n) ?? refuse(404, "milestone not found");
  db.sql.exec("UPDATE issues SET milestone = NULL WHERE milestone = ?", n);
  db.sql.exec("DELETE FROM milestones WHERE number = ?", n);
  db.emit(
    a,
    "milestone",
    { action: "deleted", milestone: { number: n, title: m.title } },
    now,
  );
}

// ---- timeline ----

/**
 * Which timeline entry a key names: an issue comment, an event, or (a pull request's) review.
 * In the order a tie at the same millisecond sorts.
 */
export type TimelineKind = "commented" | "event" | "reviewed";
export type TimelineKey = { kind: TimelineKind; id: number };

/**
 * Events the timeline leaves out: each repeats an entry it already has (the description, a
 * comment, a review), and the pages never showed them.
 */
const TIMELINE_SKIP = "('opened', 'created', 'submitted')";

/** Every entry of issue or pull request ?1's timeline: its kind (0 comment, 1 event, 2 review), id and time. */
const TIMELINE = `
    SELECT 0 AS k, id, at FROM comments WHERE review = ?1 AND path IS NULL
    UNION ALL
    SELECT 1 AS k, id, at FROM issue_events WHERE issue = ?1 AND event NOT IN ${TIMELINE_SKIP}
    UNION ALL
    SELECT 2 AS k, v.id, v.at FROM verdicts v WHERE v.review = ?1
      AND NOT (v.state = 'COMMENTED' AND v.body = ''
        AND NOT EXISTS (SELECT 1 FROM comments rc WHERE rc.pull_review = v.id))`;

/**
 * `limit` entries of issue or pull request `n`'s timeline from `offset` (GET …/issues/:n/timeline):
 * its comments, its events and, on a pull request, its submitted reviews, in time order with the
 * kind then the id breaking ties. Keys only; the caller reads each kind's rows by id. One query,
 * whatever the conversation's length. An empty COMMENTED review (no body, no inline comments) is
 * left out, as the conversation never showed it.
 */
export function timelineKeys(
  sql: SqlStorage,
  n: number,
  offset: number,
  limit: number,
): TimelineKey[] {
  if (limit <= 0) return [];
  const kinds: TimelineKind[] = ["commented", "event", "reviewed"];
  return sql
    .exec<{ k: number; id: number }>(
      `SELECT k, id FROM (${TIMELINE}) ORDER BY at, k, id LIMIT ?2 OFFSET ?3`,
      n,
      limit,
      Math.max(0, offset),
    )
    .toArray()
    .map((r) => ({ kind: kinds[r.k] ?? "event", id: r.id }));
}

/** How many entries issue or pull request `n`'s timeline has (timelineKeys). One query. */
export function timelineCount(sql: SqlStorage, n: number): number {
  return sql
    .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM (${TIMELINE})`, n)
    .one().n;
}

/** Events by id (a timeline page's), in no particular order. */
export function eventsById(sql: SqlStorage, ids: number[]): IssueEventRow[] {
  if (ids.length === 0) return [];
  return sql
    .exec<IssueEventRow>(
      "SELECT id, issue, event, actor, actor_kind AS actorKind, actor_id AS actorId, actor_owner AS actorOwner, actor_owner_type AS actorOwnerType, at, data FROM issue_events WHERE id IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray();
}

/** Issue comments by id (a timeline page's), with their reactions. */
export function commentsById(sql: SqlStorage, ids: number[]): CommentData[] {
  if (ids.length === 0) return [];
  return commentRows(
    sql,
    "id IN (SELECT value FROM json_each(?))",
    [JSON.stringify(ids)],
    ids.length,
    0,
  );
}

export function issueEvents(
  sql: SqlStorage,
  n: number,
  page: number,
  perPage: number,
  full: string | null = null,
) {
  const rows = sql
    .exec<IssueEventRow>(
      "SELECT id, issue, event, actor, actor_kind AS actorKind, actor_id AS actorId, actor_owner AS actorOwner, actor_owner_type AS actorOwnerType, at, data FROM issue_events WHERE issue = ? ORDER BY id LIMIT ? OFFSET ?",
      n,
      perPage,
      (page - 1) * perPage,
    )
    .toArray();
  return {
    items: rows,
    total: sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM issue_events WHERE issue = ?",
        n,
      )
      .one().n,
    sources: full === null ? [] : crossSources(sql, rows, full),
  };
}

/**
 * The issues and pull requests of this repository that cross-referenced issue events on this
 * page name as their source, as they are now (state, closed_at, merged_at…), so the timeline
 * shows GitHub's whole `source.issue`. At most one per event on the page: a fixed number of
 * queries (issueData), no subrequests. Another repository's source keeps what was recorded.
 */
export function crossSources(
  sql: SqlStorage,
  rows: { event: string; data: string }[],
  full: string,
): IssueData[] {
  const nums = new Set<number>();
  for (const r of rows) {
    if (r.event !== "cross-referenced") continue;
    const src = (
      JSON.parse(r.data) as { source?: { repo?: string; number?: number } }
    ).source;
    if (src?.repo === full && typeof src.number === "number")
      nums.add(src.number);
  }
  if (nums.size === 0) return [];
  const found = sql
    .exec<IssueRow>(
      `SELECT ${ISSUE_COLS} FROM issues WHERE number IN (SELECT value FROM json_each(?))`,
      json([...nums]),
    )
    .toArray();
  return issueData(sql, found);
}

// ---- references between issues (issues/refs.ts) ----

/** `owner/name` of the repository the actor acts in (acceptance repositories are bare names). */
export const fullOf = (handle: string) =>
  handle.includes("/") ? handle : `acceptance/${handle}`;

const referenced = (
  sql: SqlStorage,
  n: number,
  event: string,
  key: string,
  value: string | number,
) =>
  sql
    .exec(
      `SELECT 1 FROM issue_events WHERE issue = ? AND event = ? AND json_extract(data, '${key}') = ? LIMIT 1`,
      n,
      event,
      value,
    )
    .toArray().length > 0;

/**
 * `#n` in `text` (written on `source`): a `cross-referenced` event on each other issue here it
 * names (once per source), notifying its participants as a mention. References to other
 * repositories go out as one `collab.cross_reference_out` event (the events router hands it to
 * collab's consumer when this repository is public, which records it there). Our event types
 * carry a dot, so webhooks (GitHub's types only) never see them.
 */
export function crossReference(
  db: Db,
  a: Actor,
  source: IssueRow,
  text: string | null,
  now: number,
): void {
  const full = fullOf(a.repo);
  const src = {
    type: "issue",
    number: source.number,
    title: source.title,
    pull: source.pull === 1,
    repo: full,
  };
  const foreign: Ref[] = [];
  for (const r of references(text)) {
    if (!isLocal(r, full)) {
      foreign.push(r);
      continue;
    }
    if (r.number === source.number) continue;
    const target = issueRow(db.sql, r.number);
    if (
      target === undefined ||
      referenced(
        db.sql,
        target.number,
        "cross-referenced",
        "$.source.number",
        source.number,
      )
    )
      continue;
    timeline(db, a, target.number, "cross-referenced", { source: src }, now);
    record(
      db,
      a,
      target,
      "collab.cross_referenced",
      "created",
      { source: src },
      now,
      { timeline: false, reason: "mention" },
    );
  }
  if (foreign.length > 0)
    db.emit(
      a,
      "collab.cross_reference_out",
      { source: src, refs: foreign.slice(0, MAX_FOREIGN_REFS) },
      now,
    );
}

/** At most this many other repositories' issues are cross-referenced from one write. */
export const MAX_FOREIGN_REFS = 3;

/** Another repository's issue or pull request referenced one here (collab's consumer). */
export function crossReferencedFrom(
  db: Db,
  a: Actor,
  n: number,
  src: {
    type: string;
    number: number;
    title: string;
    pull: boolean;
    repo: string;
  },
  now: number,
): void {
  const target = issueRow(db.sql, n);
  if (target === undefined) return;
  const seen =
    db.sql
      .exec(
        "SELECT 1 FROM issue_events WHERE issue = ? AND event = 'cross-referenced' AND json_extract(data, '$.source.repo') = ? AND json_extract(data, '$.source.number') = ? LIMIT 1",
        n,
        src.repo,
        src.number,
      )
      .toArray().length > 0;
  if (seen) return;
  timeline(db, a, n, "cross-referenced", { source: src }, now);
  record(
    db,
    a,
    target,
    "collab.cross_referenced",
    "created",
    { source: src },
    now,
    { timeline: false, reason: "mention" },
  );
}

/**
 * `referenced` events one call writes, at most: a page of a push's commits (pulls/consumer.ts,
 * ≤ MAX_PUSH_COMMITS commits and COMMIT_PAGE_CHARS of messages). Past it a commit's other `#n`
 * leaves no event; its closing keywords still close.
 */
export const MAX_COMMIT_REFS = 50;

/**
 * Commits that reached the default branch (collab's consumer reads their messages, a page at a
 * time): "Fixes #n" closes issue n, attributed to whoever pushed or merged them, with the commit;
 * any other `#n` leaves a `referenced` event with the commit.
 */
/**
 * Commits that reached the default branch. `via`: they came with merged pull request `pull`,
 * whose merge commit is `commit`: what they close names both, as a "Fixes" in its body does.
 */
export function commitReferences(
  db: Db,
  a: Actor,
  commits: { oid: string; message: string }[],
  now: number,
  via?: { pull: number; commit: string },
): { files: number[] } {
  const full = fullOf(a.repo);
  // `referenced` events: at most MAX_COMMIT_REFS a call (a page of a push's commits). Closing
  // keywords aren't counted: every "Fixes #n" closes n.
  let budget = MAX_COMMIT_REFS;
  // Closing numbers no database issue holds: issue files', perhaps (conversations/close.ts).
  const files = new Set<number>();
  const elsewhere = (n: number) => {
    if (files.size < MAX_REFS && issueRow(db.sql, n) === undefined)
      files.add(n);
  };
  // The merged pull request's body: its closing numbers for issue files (closeFromPull closes the
  // database's when it merges).
  if (via !== undefined)
    for (const r of closingReferences(issueRow(db.sql, via.pull)?.body))
      if (isLocal(r, full)) elsewhere(r.number);
  for (const c of commits) {
    const closes = new Set(
      closingReferences(c.message)
        .filter((r) => isLocal(r, full))
        .map((r) => r.number),
    );
    for (const n of closes) elsewhere(n);
    const refs = [
      ...[...closes].map((number) => ({ repo: null, number })),
      ...references(c.message).filter(
        (r) => isLocal(r, full) && !closes.has(r.number),
      ),
    ];
    for (const r of refs) {
      const closing = closes.has(r.number);
      if (!closing && budget-- <= 0) continue;
      const issue = issueRow(db.sql, r.number);
      if (issue === undefined) continue;
      if (closing && issue.pull === 0 && issue.state === "open") {
        setState(
          db,
          a,
          issue,
          "closed",
          "completed",
          now,
          via === undefined
            ? { commit_id: c.oid }
            : { commit_id: via.commit, pull_request: via.pull },
        );
      } else if (
        !referenced(db.sql, r.number, "referenced", "$.commit_id", c.oid)
      ) {
        timeline(db, a, r.number, "referenced", { commit_id: c.oid }, now);
      }
    }
  }
  return { files: [...files] };
}

/** A pull request merged into the default branch: the issues its body says it fixes close. */
export function closeFromPull(
  db: Db,
  a: Actor,
  pull: IssueRow,
  commit: string,
  now: number,
): void {
  const full = fullOf(a.repo);
  for (const r of closingReferences(pull.body)) {
    if (!isLocal(r, full) || r.number === pull.number) continue;
    const issue = issueRow(db.sql, r.number);
    if (issue === undefined || issue.pull === 1 || issue.state !== "open")
      continue;
    setState(db, a, issue, "closed", "completed", now, {
      commit_id: commit,
      pull_request: pull.number,
    });
  }
}
