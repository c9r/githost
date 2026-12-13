// The conversation model (program projects/collab/notebooks/conversations-architecture.md): a
// conversation is an ordered list of entries on a subject. Entries are what someone wrote; events
// are what githost saw, derived and never stored as entries. Subjects today are issue files (shape
// C, from the record index) and database issues (issues/store.ts). Pull requests keep their own reads.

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
  kind: "human" | "agent" | null;
  /** Who pushed the commit, when that isn't the author and githost saw the push; null otherwise. */
  pushed_by: string | null;
};

export type Subject = {
  id: string;
  kind: "file" | "issue";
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
  /** The later of its last change and its newest comment. */
  updated: string;
  comments: number;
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
};

export type Event = {
  kind: string;
  who: Who | null;
  at: string;
  label?: string | undefined;
  assignee?: string | undefined;
};

export type Viewer = { write: boolean; comment: boolean; triage: boolean };

export type Conversation = {
  subject: Subject & {
    /** File subjects: the front matter, whole (keys beyond state, assignees, labels and rank pass through). */
    front: Record<string, string | string[]>;
  };
  /** The opening entry first (on the first page only), then comments in order. */
  entries: Entry[];
  /** Derived events on this page's span: database issues' timeline; [] for files until the index keeps file history. */
  events: Event[];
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
  assignee: string | undefined;
  /** updated: newest activity first; board: the board's order (rank, then newest), file subjects only. */
  sort: "updated" | "board";
  /** An offset, as the previous page's `next` gave it. */
  cursor: number;
};

export type SubjectPage = {
  subjects: Subject[];
  next: string | null;
  pending: boolean;
};

/** Subjects and comments a page holds at most. */
export const PAGE = 50;
