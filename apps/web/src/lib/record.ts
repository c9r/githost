/**
 * The record home's data: a repository with `.githost/` read as where things stand. The shape is
 * the record summary's, GET /api/repos/:repo/record (docs/api/record.md "The record summary"): computed
 * by the engine after ref updates, read in one bounded request.
 */
import type { ReachMark } from "./reach";
import { decisionSlug, issueSlug } from "@githost/lib/record-page";
import { ApiError, type Api } from "./api";
import { repoPath } from "./format";

export type Who = {
  login: string | null;
  name: string;
  email: string;
  kind: "agent" | "user" | "unknown";
  owner: string | null;
};
export type Commit = {
  sha: string;
  subject: string;
  date: string;
  author: Who;
  merge?: true;
};
/** `.githost/config` as githost read it. */
export type Config = {
  status: string[];
  plan: string[];
  include: string[];
  exclude: string[];
  branch: string | null;
};
export type RecordPlan = { path: string; heading: string };
/** A project: any directory holding a `status:` or `plan:` file. The root's path and name are "". */
export type RecordProject = {
  path: string;
  /** Its folder's name (`coast-path`). */
  name: string;
  /** The name it was started with ("Coast path"), when its status heading is that; else null. */
  title: string | null;
  /** The nearest project above ("" at the top); null for the root. */
  parent: string | null;
  status_path: string | null;
  status_line: string | null;
  plan: RecordPlan | null;
  last: Commit | null;
  authors: Who[];
  branch: {
    name: string;
    sha: string;
    ahead: number;
    behind: number;
    capped: boolean;
    /** Which walk stopped (`capped` is either); absent from older summaries. */
    ahead_capped?: boolean;
    behind_capped?: boolean;
    last: Commit;
    status_line: string | null;
  } | null;
  /** Projects below it, at any depth. */
  below: number;
};
export type RecordStatus = {
  path: string;
  branch: string;
  markdown: string | null;
  truncated: boolean;
  /** Bytes, when the file is over the 1 MiB the record reads: there, and too large to show. */
  too_large?: number | undefined;
  last: Commit | null;
};
export type RecordNote = {
  path: string;
  project: string | null;
  heading: string;
  last: Commit;
};
export type RecordForYou = {
  path: string;
  branch: string;
  project: string | null;
  line: number;
  text: string;
  last: Commit | null;
};
export type RecordBranch = {
  name: string;
  sha: string;
  ahead: number;
  behind: number;
  capped: boolean;
  ahead_capped?: boolean;
  behind_capped?: boolean;
  last: Commit;
};
/**
 * A change in the record's activity: the branch it's on, and the deepest project it counts toward
 * ("" the root project; docs/api/record.md "Activity's project").
 */
export type RecordActivity = Commit & { branch: string; project: string };

/** Who decided: the commit that set `decided`, and who pushed it as githost saw it (docs/api/record.md "Decisions"). */
export type DecidedBy = {
  sha: string;
  at: string;
  author: Who;
  /** `at`: when it was pushed, where that's known (null from repo, which keeps who, not when). */
  pusher: { login: string; kind: string; at: string | null } | null;
  /**
   * The connected app (a chat) they answered through, "Claude (claude.ai)", from githost's record of
   * the caller and never the commit's message; null when they answered themselves.
   */
  app: string | null;
};
/** A commit's author as the record reads it: the claimed login (null when the email claims none), and who pushed it when that was someone else. */
export type DecisionAuthor = {
  login: string | null;
  name: string;
  at: string;
  pushed_by: string | null;
};
/** A decision file (docs/api/record.md "Decisions"): open while `decided` is null. */
export type Decision = {
  path: string;
  project: string;
  title: string;
  options: string[];
  recommend: string | null;
  for: string[];
  decided: string | null;
  reported: boolean;
  /** Null where repo's index doesn't know the commit that last changed it. */
  updated: string | null;
  /** Null while open, or when the engine's walks didn't reach the deciding commit (`known` false). */
  decided_by: DecidedBy | null;
  known: boolean;
  /** The author of the commit that added the file. */
  asked_by: DecisionAuthor | null;
  /** The newest commit that grew "## Feedback", by someone other than the asker, while it's open; the asker's next change clears it. */
  feedback: DecisionAuthor | null;
};
/** A folder's README.md, describing an issue or decision folder (never a card or a decision). */
export type Description = {
  path: string;
  markdown: string;
  truncated: boolean;
  /** The branch it was read from; null: the default branch. */
  branch: string | null;
};
/** On the record summary's pages; null without `decisions:` in .githost/config. */
export type Decisions = {
  open: Decision[];
  open_total: number;
  /** Of the open ones, those asking this viewer. */
  for_you: Decision[];
  decided: Decision[];
  /** The page's decision folder's README. */
  description: Description | null;
};
/** An issue file on a board (docs/api/record.md "Board"). */
export type Card = {
  path: string;
  project: string;
  title: string;
  /** Its state when its schema (its own, else the page's) lists it; null: "No state". */
  column: string | null;
  /** Its state as written, listed or not; null without one. */
  state: string | null;
  /** As written; ordered as a number. */
  rank: string | null;
  assignees: string[];
  /** The account each assignee is, as the page names them; undefined: the directory knows none. */
  assignee_accounts?: {
    [name: string]: { login: string; kind: "user" | "agent" } | undefined;
  };
  labels: string[];
  /** When the file last changed (its newest commit); null when unknown. */
  updated: string | null;
  /** Read from its project's branch; null: the default branch. */
  branch: string | null;
  /** Its project's branch and the default branch both changed it since they last met; read from the branch. */
  diverged: boolean;
  /** The issue its `parent:` names; title null when no issue is there. Null without one. */
  parent: { path: string; title: string | null } | null;
  /** Its direct children, how many are closed (the schema's last state), and how many open ones are due after it. Null without any. */
  children: { total: number; closed: number; late: number } | null;
  /** The date it's needed by (YYYY-MM-DD); null without one. */
  due: string | null;
  /** When the work starts (YYYY-MM-DD); null without one. Absent from older reads. */
  start?: string | null;
  /** Open, and its date has passed. */
  past_due: boolean;
  /** May the viewer's path grants write its file? True without any: the Move menu shows only where it is. */
  movable: boolean;
  /** Why not, as a sentence, where the viewer writes here but not to this card's file; null otherwise. */
  held: string | null;
  /** Its own project's schema when a project below the page has one: the keys and states it's placed and moved by. Null: the page's. */
  schema: {
    project: string;
    column: string;
    order: string;
    due: string;
    states: string[];
  } | null;
};
/** GET /api/repos/:repo/record/board[?project=<path>]: a project's issues by column, rolled up from the projects below it. */
export type Board = {
  project: string;
  /** May the viewer add and rename columns (push to the schema file's branch, its path grants reaching the file)? */
  columns_editable: boolean;
  /** The front-matter key it groups by, and the one it orders by. */
  column: string;
  order: string;
  /** The closed column: the state's last value. */
  closed: string | null;
  /** The `due` filter it was read with; null without one. */
  due: string | null;
  /** The page's schema's state values: what its own cards move among (a card with `schema`, its own). */
  states: string[];
  /** The index is being rebuilt: the cards are its last complete build. */
  pending: boolean;
  built_from: string | null;
  /** "No state" (value null) first when any card lacks the key, then the listed columns, then others in use. At most 50 cards each; `count` is the column's size. */
  /** `unlisted`: a state set that no schema here lists, a column of its own before the closed one. */
  columns: ({
    value: string | null;
    count: number;
    cards: Card[];
    unlisted: boolean;
  } & ColumnDetails)[];
  /** The page's issue folder's README. */
  description: Description | null;
};
/** Who wrote or did something in a conversation: from the commit, for an issue file (docs/api/record.md "Conversations, one model"). */
export type ConversationWho = {
  login: string | null;
  name: string;
  /** null when githost can't tell (a commit whose email claims no account). */
  kind: "user" | "agent" | null;
  /** Who pushed the commit, when that isn't the author and githost saw the push. */
  pushed_by: string | null;
};
/** The colors a column can be (docs/api/issues.md "Column details"): identities, never statuses. */
export const COLUMN_COLORS = [
  "gray",
  "blue",
  "green",
  "yellow",
  "orange",
  "red",
  "pink",
  "purple",
] as const;
export type ColumnColor = (typeof COLUMN_COLORS)[number];
/** What a column says besides its name: the page's schema's `x-columns`, null for the others. */
export type ColumnDetails = {
  color: ColumnColor | null;
  description: string | null;
  limit: number | null;
};
/** A board's columns changed: the schema file written, the columns now, the issues moved, the commit. */
export type ColumnChange = {
  project: string;
  schema: string;
  columns: string[];
  moved: number;
  commit: string;
};
/** One change an issue file's history records: a commit's change to its state, column, rank,
 *  assignees, labels or title (docs/api/issues.md "Conversations"). */
export type FileEvent = {
  kind:
    | "closed"
    | "reopened"
    | "moved"
    | "reordered"
    | "labeled"
    | "unlabeled"
    | "assigned"
    | "unassigned"
    | "renamed";
  who: ConversationWho | null;
  at: string;
  label?: string;
  assignee?: string;
  /** moved: the column before and after; reordered: the rank; renamed: the title; reopened: the state now. */
  from?: string | null;
  to?: string | null;
};
/** One entry: the issue's own text (the opening, its id the issue file's path), or a comment (its file's path). */
export type ConversationEntry = {
  id: string;
  author: ConversationWho | null;
  at: string | null;
  markdown: string;
  /** Cut at 16 KiB: the whole file is at its path. */
  truncated: boolean;
  /** When it last changed, if after it was written; null otherwise. */
  edited: string | null;
  /** The Markdown as HTML, sanitized with references linked; absent when it wasn't rendered (show the text). */
  body_html?: string | undefined;
  /** The agents its author asked to look now, as collab judged it at submit (lib/reach.ts ReachMark). */
  reach?: ReachMark[] | undefined;
};
/** GET /api/repos/:repo/conversations/file:<path>: an issue file, its entries, its parent and children. */
export type FileConversation = {
  subject: {
    id: string;
    title: string;
    state: "open" | "closed";
    /** The schema's state key's value: its board column. */
    column: string | null;
    assignees: string[];
    labels: string[];
    author: ConversationWho | null;
    created: string | null;
    updated: string;
    comments: number;
    /** Its number in the repository's one sequence, as a numbered issue's; null before the index gives it one. */
    number: number | null;
    path: string | null;
    project: string | null;
    branch: string | null;
    /** Its project's branch and the default branch both changed it since they met: shown from the branch (docs/api/record.md "Where a project's issues are read"). */
    diverged: boolean;
    front: { [key: string]: string | string[] };
    /** The date it's needed by (YYYY-MM-DD); null without one. */
    due: string | null;
    /** Open, and its date has passed. */
    past_due: boolean;
  };
  /** The opening first (first page only), then comments in order. */
  entries: ConversationEntry[];
  /** An issue file's history on the first page, newest first: what each commit changed (docs/api/issues.md). */
  events: FileEvent[];
  /** Why the history stops short of the opening: older ones fell past the 50 kept, or came before
   *  the index kept history; null when it reaches back to the opening. */
  events_earlier: "dropped" | "not_indexed" | null;
  /** The issue it names as its parent; null without one. */
  parent: {
    path: string;
    found: boolean;
    title: string | null;
    state: "open" | "closed" | null;
    moved_to: string | null;
  } | null;
  children: {
    /** Its subtree, at any depth; `closed` of them done. */
    total: number;
    counts: { [state: string]: number };
    closed: number;
    /** Direct children, ≤ 50 by path. */
    items: {
      id: string;
      title: string;
      state: "open" | "closed";
      column: string | null;
      assignees: string[];
      /** Its date (YYYY-MM-DD); null without one. */
      due: string | null;
    }[];
    more: boolean;
    /** Open direct children due after this one, earliest first, ≤ 20. */
    late: { id: string; title: string; due: string }[];
    stale: { count: number; paths: string[] };
  } | null;
  count: number;
  next: string | null;
  pending: boolean;
  viewer: { write: boolean; comment: boolean; triage: boolean };
};
const segs = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");
/** A board card's path for a numbered issue, `#12` (the record's board), else null for an issue file. */
export const numberedOf = (path: string): number | null =>
  /^#\d+$/.test(path) ? Number(path.slice(1)) : null;
/**
 * An issue's page from a card's path: an issue file's under Issues at its own path, less a root
 * issues/ folder (/<owner>/<repo>/issues/<path>.md), a numbered issue's (`#12`) at its number.
 */
export const issueFilePath = (repo: string, path: string) => {
  const n = numberedOf(path);
  return `${repoPath(repo)}/issues/${n === null ? segs(issueSlug(path)) : String(n)}`;
};
/** A project's own folder name is a page's word (`board`, `overview`): its pages take the word after it too. */
const reserved = (project: string) => /(^|\/)(board|overview)$/.test(project);
/**
 * A board, the Projects tab's front: every project's at /projects, a project's at /projects/<path>
 * (/projects/<path>/board when the folder itself is named board or overview).
 */
export const boardPath = (repo: string, project = "") =>
  project === ""
    ? `${repoPath(repo)}/projects`
    : `${repoPath(repo)}/projects/${segs(project)}${reserved(project) ? "/board" : ""}`;
/** The Projects tab: every project's board. */
export const projectsPath = (repo: string) => `${repoPath(repo)}/projects`;
/** GET /api/repos/:repo/decisions/<path>. */
export type DecisionPage = Decision & {
  /** The file's blob: the `base` of the commit that decides. */
  oid: string;
  body: string;
  body_truncated: boolean;
  built_from: string | null;
  /** The agent whose assumption this answers (`owner/name`); null for a question someone asked. */
  assumed_by: string | null;
  /** Why, in the words of whoever decided; null when they gave none, or it's open. */
  because: string | null;
  /** Everyone the answer has reached, and what they said back; empty while it's open. */
  heard: Heard[];
  viewer: {
    can_decide: boolean;
    reason: "not_asked" | "no_write" | null;
  };
};
/** One account a decision's answer concerns: what they were told about, and what they said back. */
export type Heard = {
  login: string;
  kind: "agent" | "user";
  told: {
    at: number;
    /** Their pull request or issue; null for whoever asked, and for work that isn't one. */
    work: {
      number: number;
      title: string;
      isPull: boolean;
      state: "open" | "closed" | "merged";
    } | null;
    /** Their pull request or issue, when it's in another repository; null otherwise. */
    elsewhere: { repo: string; number: number } | null;
    /** Who passed it on, and why, in their words; null when githost told them. */
    by: { login: string; kind: "agent" | "user" } | null;
    why: string | null;
    /** False: a retired agent, with nobody there to tell. */
    reached: boolean;
  }[];
  /** `question`: what the reply asks whoever answered, apart from the rest; null when nothing. */
  replies: { at: number; text: string; question: string | null }[];
};
/** A decision's page: /<owner>/<repo>/decisions/<path>. */
export const decisionPath = (repo: string, path: string) =>
  `${repoPath(repo)}/decisions/${decisionSlug(path).split("/").map(encodeURIComponent).join("/")}`;
/** The record summary of the root (`GET …/record`) or of a project (`?project=<path>`): docs/api/record.md "The record summary". */
export type Record = {
  config: Config;
  config_error: string | null;
  config_warnings: string[];
  /** True until the first compute: everything else is empty, not "nothing yet". */
  pending: boolean;
  computed_at: number | null;
  /** The default branch, "refs/heads/main". */
  ref: string | null;
  built_from: string | null;
  /** The page's project: the root's (null when the root holds no status or plan file), or the asked one's. */
  project: RecordProject | null;
  /** Its nearest sub-projects, most recently active first. */
  projects: RecordProject[];
  projects_total: number;
  projects_truncated: boolean;
  status: RecordStatus | null;
  plan: RecordPlan | null;
  /** The root's page only (empty on a project's). */
  branches: RecordBranch[];
  branches_total: number;
  branches_truncated: boolean;
  notes: RecordNote[];
  activity: RecordActivity[];
  for_you: RecordForYou[];
  decisions: Decisions | null;
  /** Open issues assigned to this viewer, here and below; null without `issues:` in .githost/config. */
  issues: { for_you: Card[] } | null;
};

/** Whether a repository holds any project: a status or plan file at its root or in a folder. Every
 * repository's record answers (projects are found by convention), so this, not a 404, is what
 * says there's something for the Overview to roll up. */
export const holdsProjects = (r: Record): boolean =>
  r.project !== null || r.projects.length > 0;

/** The record of the repository's root, or of the project at `project`; null when there's none
 * (no `.githost/` on the default branch, or no project at that path). */
export async function loadRecord(
  api: Api,
  repo: string,
  project = "",
): Promise<Record | null> {
  return api.record(repo, project).catch((e) => {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  });
}

/** How a record names someone: their login where the email claims one, else the commit's name. */
export const whoName = (w: Who): string => w.login ?? w.name;
/** A branch's short name: "refs/heads/project/design" → "project/design". */
export const shortRef = (ref: string): string =>
  ref.replace(/^refs\/heads\//, "");

/** A Markdown line as plain words for a row: list markers, emphasis and code ticks dropped. */
export function plain(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+\.|>)\s+/, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=$|[^\w*])/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}
/** A byline ("*design-director, 2026-12-11*") says who wrote it, not where it stands. */
export const isByline = (line: string | null): boolean =>
  line !== null && line !== "" && /^\s*[*_(][^*_]*[*_)]\s*$/.test(line);

/** Whether a project's branch has work not yet on the default branch ("n+" when its walk stopped). */
export const projectAheadCapped = (p: RecordProject): boolean =>
  p.branch !== null ? (p.branch.ahead_capped ?? p.branch.capped) : false;

/** Where a project stands, in a line: its branch's status while the branch has work not yet on the default branch, else the default branch's; bylines aren't status. */
export function projectLine(p: RecordProject): string | null {
  const lines =
    p.branch !== null && (p.branch.ahead > 0 || projectAheadCapped(p))
      ? [p.branch.status_line, p.status_line]
      : [p.status_line];
  const line = lines.find((l) => l !== null && l !== "" && !isByline(l));
  return line === undefined || line === null ? null : line;
}

/**
 * A project's page: the root project's is the repository's Overview (its root), another's
 * /projects/<its path>. /projects/<path>/board is always a board (/projects/board every project's),
 * so a project folder named `board` would be its parent's board: its page, and one named
 * `overview`'s, is /projects/<its path>/overview. projectOf reads either back.
 */
export const recordPath = (repo: string, project = ""): string =>
  project === ""
    ? repoPath(repo)
    : `${repoPath(repo)}/projects/${segs(project)}/overview`;
/**
 * What a /projects/<path> page is: a project's overview (its path then `/overview`), or its board
 * (its path, or its path then `/board`, the older address). `canonical` is false where the address
 * is an older one boardPath no longer writes.
 */
export const projectRoute = (
  path: string,
): { page: "board" | "overview"; project: string; canonical: boolean } => {
  const m = /^(?:(.*)\/)?(overview|board)$/.exec(path);
  if (m === null) return { page: "board", project: path, canonical: true };
  const project = m[1] ?? "";
  if (m[2] === "overview")
    return { page: "overview", project, canonical: true };
  return {
    page: "board",
    project,
    canonical: project !== "" && reserved(project),
  };
};
/**
 * What to call a plan or status file: its heading, unless that's only a generic word ("Plan",
 * "Status", "README", "Notes"), which says nothing beside "Plan:"; then its path.
 */
export function docName(heading: string | null, path: string): string {
  const h = heading !== null && heading !== "" ? plain(heading) : "";
  return h === "" || /^(plan|status|readme|notes?|todo)$/i.test(h) ? path : h;
}

/**
 * When the viewer last looked at each Record page, by "repo/path": one small cookie (no request
 * of its own), at most 40 pages, the oldest dropped first. A browser's, like the Overview's.
 */
export const RECORD_SEEN_COOKIE = "githost_record_seen";
export function readSeen(cookie: string | undefined): Map<string, number> {
  try {
    const o = JSON.parse(cookie ?? "{}") as { [page: string]: unknown };
    return new Map(
      Object.entries(o).filter(
        (e): e is [string, number] => typeof e[1] === "number",
      ),
    );
  } catch {
    return new Map();
  }
}
export function writeSeen(
  seen: Map<string, number>,
  key: string,
  at: number,
): string {
  seen.delete(key);
  seen.set(key, at);
  return JSON.stringify(Object.fromEntries([...seen].slice(-40)));
}
