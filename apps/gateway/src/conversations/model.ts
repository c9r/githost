// The conversation model (program projects/collab/notebooks/conversations-architecture.md): a
// conversation is an ordered list of entries on a subject. Entries are what someone wrote; events
// are what githost saw, derived and never stored as entries. Subjects today are issue files (shape
// C, from the record index) and database issues (issues/store.ts). Pull requests keep their own reads.

import type { ReachMark } from "../issues/reach-types";

/** A subject's id: `file:<path>` for an issue file, `issue:<n>` for a database issue. */
export type SubjectId =
  | { kind: "file"; path: string }
  | { kind: "issue"; number: number };

/** Parses `file:<path>` or `issue:<n>`; undefined for anything else. */
export function parseSubject(id: string): SubjectId | undefined {
  if (id.startsWith("file:")) {
    const path = id.slice(5).replace(/^\/+/, "");
    return path.endsWith(".md") && !path.split("/").includes("..")
      ? { kind: "file", path }
      : undefined;
  }
  const n = /^issue:([1-9][0-9]{0,9})$/.exec(id)?.[1];
  return n !== undefined && Number(n) < 2 ** 31
    ? { kind: "issue", number: Number(n) }
    : undefined;
}

export const subjectId = (s: SubjectId): string =>
  s.kind === "file" ? `file:${s.path}` : `issue:${s.number}`;

/** Who wrote or did something: from the commit for file subjects, from the row for database ones. */
export type Who = {
  login: string | null;
  name: string;
  /** null when githost can't tell (a commit whose email claims no account). */
  kind: "user" | "agent" | null;
  /** Who pushed the commit, when that isn't the author and githost saw the push; null otherwise. */
  pushed_by: string | null;
};

export type Subject = {
  id: string;
  kind: "file" | "issue";
  /** An issue file both its project's branch and the default branch changed since they met (docs/api/record.md "Where a project's issues are read"); false for a database issue. */
  diverged: boolean;
  title: string;
  state: "open" | "closed";
  /** The board column (the column key's value, a list read as its first item); null without one. */
  column: string | null;
  /** The order key's value (`rank`), a number, lower first; null without one or when it isn't a number. */
  rank: number | null;
  assignees: string[];
  labels: string[];
  author: Who | null;
  /** When it was opened; null when the index didn't find the commit that added the file. */
  created: string | null;
  /** The later of its last change and its newest comment; null when neither is known (a file subject's last change the index couldn't date). */
  updated: string | null;
  comments: number;
  /** File subjects: the date it's needed by (its schema's due key, YYYY-MM-DD); null without one, and for database subjects. */
  due: string | null;
  /** Open, and its date has passed (UTC, by the host's clock). */
  past_due: boolean;
  /** File subjects: the issue file, its project, and the branch it's read from (null: the default). */
  path: string | null;
  project: string | null;
  branch: string | null;
  /** Database subjects: the issue's number. */
  number: number | null;
};

export type Entry = {
  /** The comment file's path (the issue file's for the opening entry), or a database comment's id. */
  id: string;
  author: Who | null;
  at: string | null;
  markdown: string;
  /** Cut at 16 KiB: the whole file is at its path. */
  truncated: boolean;
  /** When it was last edited, if it was after it was written; null otherwise. */
  edited: string | null;
  /**
   * The Markdown as HTML, through the one renderer (bodies.ts: sanitized, references linked), as
   * a database comment's body_html; absent when the renderer couldn't (show the text).
   */
  body_html?: string | undefined;
  /**
   * The agents its commenter asked to look now (issues/reach.ts): "asked builder-7 to look now".
   * Absent when none (a plain send is an ordinary comment).
   */
  reach?: ReachMark[] | undefined;
};

export type Event = {
  kind: string;
  who: Who | null;
  at: string;
  label?: string | undefined;
  assignee?: string | undefined;
  /** A file's `moved` and `reordered` (state or rank, before and after), and `reopened`'s state. */
  from?: string | null | undefined;
  to?: string | null | undefined;
};

/** The issue a file subject names as its parent. */
export type ParentRef = {
  /** The parent key's value, resolved like a Markdown link from the file, else from the top; as written when it's in neither place. */
  path: string;
  /** Whether the index holds an issue there; when it doesn't, the link dangles. */
  found: boolean;
  title: string | null;
  state: "open" | "closed" | null;
  /** A dangling link: where an issue at `path` was renamed to, when a push's rename says so. */
  moved_to: string | null;
};

/** A file subject's children: the issues whose parent is it, and its whole subtree's states. */
export type Children = {
  /** Issues in the subtree, at any depth. */
  total: number;
  /**
   * The subtree has more than the count reads (conversations/read.ts SUBTREE_ROWS, 1000 issues):
   * `total` and `counts` are of the first 1000 only. Levels past 32 aren't counted (a cycle of
   * parents stops there too); a tree that deep is past any plan's.
   */
  incomplete: boolean;
  /** The subtree by state value (`""`: none), and how many of them are closed. */
  counts: Record<string, number>;
  closed: number;
  /** Its direct children, ≤ 50 by path; `more` past them. */
  items: {
    id: string;
    title: string;
    state: "open" | "closed";
    column: string | null;
    assignees: string[];
    due: string | null;
  }[];
  more: boolean;
  /** Open direct children due after this issue (its own `due`), earliest first, ≤ 20: "2 are due after this". Empty without a date. */
  late: { id: string; title: string; due: string }[];
  /** More open children are due after this issue than `late` lists. */
  late_more: boolean;
  /** Children whose parent names a path this issue was renamed from: "update N links". */
  stale: { count: number; paths: string[] };
};

export type Viewer = { write: boolean; comment: boolean; triage: boolean };

export type Conversation = {
  subject: Subject & {
    /** File subjects: the front matter, whole (keys beyond state, assignees, labels and rank pass through). */
    front: Record<string, string | string[]>;
  };
  /** The opening entry first (on the first page only), then comments in order. */
  entries: Entry[];
  /** File subjects: the parent it names, or null without one. */
  parent: ParentRef | null;
  /** File subjects: its children and subtree; null for database subjects. */
  children: Children | null;
  /**
   * Who assigned each assignee, in the subject's order: for a file, the agent that pushed the
   * change adding them (null: unknown: several pushed between two passes, or the index was
   * rebuilt); for a database issue, the actor of its latest `assigned` event.
   */
  assigned_by: { assignee: string; by: string | null }[];
  /**
   * Derived events: a database issue's timeline on this page's span; an issue file's history
   * (record.ts subjectHistory, its last 50 commits) on the first page, newest first.
   */
  events: Event[];
  /**
   * An issue file's events are cut: "dropped" (past its last 50 commits) or "not_indexed" (from
   * before the history index); the rest is in `git log --follow -- <path>`. Null when they reach
   * back to the file's creation, and for database issues.
   */
  events_earlier: "dropped" | "not_indexed" | null;
  /**
   * A database issue's page span had more timeline events than a page shows (4 × 50, the first
   * by id): the rest are on GET /repos/:owner/:repo/issues/:n/events. Absent otherwise.
   */
  events_truncated?: boolean | undefined;
  /** All the comments, past this page too. */
  count: number;
  /** The cursor for the next page, opaque; null on the last. */
  next: string | null;
  /** The issue index is being rebuilt: this is its last complete build. */
  pending: boolean;
};

export type SubjectFilter = {
  state: "open" | "closed" | "all";
  kind: "file" | "issue" | undefined;
  /** A project path ("" the root): its issue files and those below it; database issues only at the root. */
  project: string | undefined;
  /** A login, `none` (no one) or `*` (anyone). */
  assignee: string | undefined;
  /** A label's name, any case. */
  label: string | undefined;
  /** The opener's login: a database issue's author, an issue file's from the commit that added it. */
  author: string | undefined;
  /** Database issues only: a milestone's number, `none` or `*`. Issue files have none, so a number or `*` leaves them out. */
  milestone: string | undefined;
  /** updated: newest activity first; board: the board's order (rank, then newest), file subjects only. */
  sort: "updated" | "board";
  /** An offset, as the previous page's `next` gave it. */
  cursor: number;
};

export type SubjectPage = {
  subjects: Subject[];
  next: string | null;
  pending: boolean;
  /** Open and closed subjects under the same filter, whatever the page's state. */
  counts: { open: number; closed: number };
};

/** Subjects and comments a page holds at most. */
export const PAGE = 50;
