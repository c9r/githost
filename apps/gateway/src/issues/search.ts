// What issue and pull request search reads from a Repo DO (projects/search/notebooks/metadata.md,
// "issues and pull requests"): a bounded page of documents, read-only. The search consumer drives
// it with a cursor, one page per call. Written by search-gateway; collab owns the tables.

import { prunedThrough } from "../events/emit";

/** Event types after which an issue's search document may have changed (the events router sends these to search: src/events/queue.ts). */
export const SEARCH_EVENT_TYPES = ["issues", "pull_request", "issue_comment", "pull_request_review", "pull_request_review_comment", "label"];

/** Issues per page, and the event rows one incremental page scans. */
export const DOC_PAGE = 100;
const EVENT_SCAN = 500;
const BODY_MAX = 64 * 1024;
const COMMENTS_MAX = 32 * 1024;
const COMMENTS_READ = 200;

export interface IssueDoc {
  number: number;
  pull: boolean;
  title: string;
  body: string;
  author: string;
  state: "open" | "closed";
  state_reason: string | null;
  merged: boolean;
  draft: boolean;
  labels: { name: string; color: string }[];
  assignees: string[];
  commenters: string[];
  /** Comment bodies, newest last, cut at COMMENTS_MAX characters. */
  comment_text: string;
  comments: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}

/**
 * One page. `afterNumber` set: a full pass, issues by number (backfill). Otherwise: the issues
 * events after `afterSeq` touched. `restart`: an event changed documents it doesn't name (a
 * label renamed or deleted), so the caller should run a full pass. `seq` is the event cursor to
 * resume from; `next` the number to resume a full pass from, null when it's done; `more`: call
 * again.
 */
export function searchDocs(
  sql: SqlStorage,
  afterSeq: number,
  afterNumber: number | null,
): { docs: IssueDoc[]; seq: number; next: number | null; restart: boolean; more: boolean } {
  const maxSeq = sql.exec<{ s: number | null }>("SELECT max(seq) AS s FROM repo_events").one().s ?? 0;
  // A cursor behind the outbox's prune (7 days, events/emit.ts) missed events that are gone:
  // only a full pass is sure to cover what they touched.
  if (afterNumber === null && afterSeq < prunedThrough(sql)) return { docs: [], seq: maxSeq, next: 0, restart: true, more: true };
  if (afterNumber !== null) {
    const nums = sql
      .exec<{ number: number }>("SELECT number FROM issues WHERE number > ? ORDER BY number LIMIT ?", afterNumber, DOC_PAGE)
      .toArray()
      .map((r) => r.number);
    return { docs: docsOf(sql, nums), seq: afterNumber === 0 ? maxSeq : afterSeq, next: nums.length === DOC_PAGE ? nums[nums.length - 1] : null, restart: false, more: nums.length === DOC_PAGE };
  }
  const types = SEARCH_EVENT_TYPES.map(() => "?").join(",");
  const rows = sql
    .exec<{ seq: number; type: string; number: number | null }>(
      `SELECT seq, type, json_extract(payload, '$.number') AS number FROM repo_events WHERE seq > ? AND type IN (${types}) ORDER BY seq LIMIT ?`,
      afterSeq, ...SEARCH_EVENT_TYPES, EVENT_SCAN,
    )
    .toArray();
  const nums = new Set<number>();
  // Every event up to `seq` is covered by this page's documents.
  let seq = afterSeq;
  let cut = rows.length === EVENT_SCAN;
  for (const r of rows) {
    if (r.type === "label") return { docs: [], seq: maxSeq, next: 0, restart: true, more: true };
    if (typeof r.number === "number" && !nums.has(r.number)) {
      if (nums.size === DOC_PAGE) {
        cut = true;
        break;
      }
      nums.add(r.number);
    }
    seq = r.seq;
  }
  return { docs: docsOf(sql, [...nums]), seq: cut ? seq : maxSeq, next: null, restart: false, more: cut };
}

function docsOf(sql: SqlStorage, nums: number[]): IssueDoc[] {
  if (!nums.length) return [];
  const list = JSON.stringify(nums);
  const issues = sql
    .exec<{
      number: number; pull: number; title: string; body: string; author: string; state: string; state_reason: string | null;
      created_at: number; updated_at: number; closed_at: number | null; r_state: string | null; draft: number | null; r_updated: number | null;
    }>(
      `SELECT i.number, i.pull, i.title, i.body, i.author, i.state, i.state_reason, i.created_at, i.updated_at, i.closed_at,
              r.state AS r_state, r.draft, r.updated_at AS r_updated
       FROM issues i LEFT JOIN reviews r ON r.id = i.number AND i.pull = 1
       WHERE i.number IN (SELECT value FROM json_each(?)) ORDER BY i.number`,
      list,
    )
    .toArray();
  const labels = group(sql.exec<{ issue: number; name: string; color: string }>(
    "SELECT il.issue, l.name, l.color FROM issue_labels il JOIN labels l ON l.id = il.label WHERE il.issue IN (SELECT value FROM json_each(?)) ORDER BY l.name",
    list,
  ).toArray());
  const assignees = group(sql.exec<{ issue: number; login: string }>(
    "SELECT issue, login FROM issue_assignees WHERE issue IN (SELECT value FROM json_each(?)) ORDER BY login",
    list,
  ).toArray());
  const comments = group(sql.exec<{ issue: number; author: string; body: string; path: string | null }>(
    // The newest COMMENTS_READ of each thread, oldest first: a long thread never loads whole.
    `SELECT issue, author, body, path FROM (
       SELECT review AS issue, author, substr(body, 1, ${COMMENTS_MAX}) AS body, path, id,
              ROW_NUMBER() OVER (PARTITION BY review ORDER BY id DESC) AS k
       FROM comments WHERE review IN (SELECT value FROM json_each(?))
     ) WHERE k <= ${COMMENTS_READ} ORDER BY id`,
    list,
  ).toArray());
  const counts = new Map(sql.exec<{ issue: number; n: number }>(
    "SELECT review AS issue, count(*) AS n FROM comments WHERE path IS NULL AND review IN (SELECT value FROM json_each(?)) GROUP BY review",
    list,
  ).toArray().map((r) => [r.issue, r.n]));
  const authors = group(sql.exec<{ issue: number; author: string }>(
    "SELECT DISTINCT review AS issue, author FROM comments WHERE review IN (SELECT value FROM json_each(?))",
    list,
  ).toArray());
  return issues.map((i) => {
    const cs = comments.get(i.number) ?? [];
    let text = cs.map((c) => c.body).join("\n");
    if (text.length > COMMENTS_MAX) text = text.slice(text.length - COMMENTS_MAX);
    const merged = i.r_state === "merged";
    return {
      number: i.number,
      pull: i.pull === 1,
      title: i.title,
      body: i.body.slice(0, BODY_MAX),
      author: i.author,
      state: i.state === "open" && !merged && i.r_state !== "closed" ? "open" : "closed",
      state_reason: i.state_reason,
      merged,
      draft: i.draft === 1,
      labels: (labels.get(i.number) ?? []).map((l) => ({ name: l.name, color: l.color })),
      assignees: (assignees.get(i.number) ?? []).map((a) => a.login),
      commenters: (authors.get(i.number) ?? []).map((c) => c.author),
      comment_text: text,
      comments: counts.get(i.number) ?? 0,
      created_at: i.created_at,
      updated_at: Math.max(i.updated_at, i.r_updated ?? 0),
      closed_at: i.closed_at,
    };
  });
}

function group<T extends { issue: number }>(rows: T[]): Map<number, T[]> {
  const m = new Map<number, T[]>();
  for (const r of rows) m.set(r.issue, [...(m.get(r.issue) ?? []), r]);
  return m;
}

