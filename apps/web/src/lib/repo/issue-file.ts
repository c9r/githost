// An issue file's page from repo's record (RecordClient.readRecordFile): the Conversation mapped onto
// the FileConversation the page already draws (components/record/IssueFile.astro). Open or closed,
// its due date and its history's events are read by the issue's own schema keys (`schema`), as
// repo's board and children read them. People are account ids, named in one directory batch
// (issueFilePeople, then people()).

import * as Record_ from "@githost/repo/record";
import type { Subject } from "../conversations-model";
import type {
  ConversationEntry,
  ConversationWho,
  FileConversation,
  FileEvent,
} from "../record";
import type { People } from "./collab";

const iso = (ms: number): string => new Date(ms).toISOString();
const first = (
  v: string | readonly string[] | null | undefined,
): string | null =>
  v === null || v === undefined
    ? null
    : typeof v === "string"
      ? v
      : (v[0] ?? null);
const strings = (v: string | readonly string[] | null | undefined): string[] =>
  v === null || v === undefined ? [] : typeof v === "string" ? [v] : [...v];
const today = (): string => new Date(Date.now()).toISOString().slice(0, 10);

/**
 * A `due:` value as a date: an ISO calendar date (`2026-12-20`, a list read as its first item);
 * null for anything else ("Q3", "2026-12"), which reads as no date.
 */
export function dueOf(
  v: string | readonly string[] | null | undefined,
): string | null {
  const s = first(v);
  if (s === null || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s
    ? s
    : null;
}

// The history tracks these keys by name (the engine's issues.rs HISTORY_KEYS), whatever the
// project's schema calls its state and rank.
const HISTORY_STATE = "state";
const HISTORY_RANK = "rank";

/** The account ids an issue's page names: its author, its comments' and its history's, and whom they asked to look. */
export function issueFilePeople(c: Record_.Conversation): number[] {
  const files = [c.file, ...c.comments];
  const authors = [
    ...files.flatMap((f) => (f.added === null ? [] : [f.added.author])),
    ...files.flatMap((f) => (f.changed === null ? [] : [f.changed.author])),
    ...c.history.map((h) => h.author),
  ];
  return [
    ...authors.flatMap((a) => (a.accountId === null ? [] : [a.accountId])),
    ...files.flatMap((f) => (f.reach ?? []).map((m) => m.accountId)),
  ];
}

/** The names its files assign: its own, its children's, and those its history gave it or took off. */
export function issueFileNames(c: Record_.Conversation): string[] {
  return [
    ...strings(c.file.front["assignees"]),
    ...(c.children?.items ?? []).flatMap((k) => [...k.assignees]),
    ...c.history.flatMap((h) => {
      const ch = h.changed["assignees"];
      return ch === undefined ? [] : [...strings(ch.new), ...strings(ch.old)];
    }),
  ];
}

/** Whom repo credits: who pushed it (record-credit.ts), with the commit's author line only as a claim. */
function whoOf(w: Record_.Who, who: People): ConversationWho {
  const claimed = w.claimed === undefined ? {} : { claimed: w.claimed.name };
  if (w.accountId === null)
    return {
      login: null,
      name: w.name,
      kind: null,
      pushed_by: null,
      ...claimed,
    };
  const u = who(w.accountId);
  return {
    login: u.login,
    name: w.name,
    kind: u.type === "Bot" ? "agent" : "user",
    // The account is the pusher: no one else to name.
    pushed_by: null,
    ...claimed,
  };
}

function entryOf(
  f: Record_.FileFull,
  who: People,
  html: string | undefined,
): ConversationEntry {
  return {
    id: f.path,
    author: f.added === null ? null : whoOf(f.added.author, who),
    at: f.added === null ? null : iso(f.added.at),
    markdown: f.body,
    truncated: f.bodyTruncated,
    edited: f.edited && f.changed !== null ? iso(f.changed.at) : null,
    // Anyone who can push can change another's text: whose words they are now is said.
    ...(f.edited &&
    f.changed !== null &&
    (f.changed.author.accountId === null ||
      f.changed.author.accountId !== f.added?.author.accountId)
      ? { edited_by: whoOf(f.changed.author, who) }
      : {}),
    ...(html === undefined ? {} : { body_html: html }),
    ...(f.reach === undefined || f.reach.length === 0
      ? {}
      : {
          reach: f.reach.map((m) => ({
            agent: who(m.accountId).login,
            act: m.act,
          })),
        }),
  };
}

/** One history entry's changes as the page's events: state, labels, assignees and rank. */
function eventsOf(
  h: Record_.HistoryEntry,
  keys: Record_.IssueKeys,
  who: People,
): FileEvent[] {
  if (h.created) return [];
  const base = { who: whoOf(h.author, who), at: iso(h.at) };
  return Object.entries(h.changed).flatMap(([key, ch]): FileEvent[] => {
    if (key === HISTORY_STATE) {
      const from = first(ch.old);
      const to = first(ch.new);
      const closed = keys.state.closed;
      if (to === closed && from !== closed)
        return [{ ...base, kind: "closed" }];
      if (from === closed && to !== closed)
        return [{ ...base, kind: "reopened", to }];
      return from === to ? [] : [{ ...base, kind: "moved", from, to }];
    }
    if (key === HISTORY_RANK) {
      const from = first(ch.old);
      const to = first(ch.new);
      return from === to ? [] : [{ ...base, kind: "reordered", from, to }];
    }
    if (key === "labels" || key === "assignees") {
      const was = strings(ch.old);
      const now = strings(ch.new);
      const added = now.filter((x) => !was.includes(x));
      const gone = was.filter((x) => !now.includes(x));
      return key === "labels"
        ? [
            ...added.map((label): FileEvent => ({
              ...base,
              kind: "labeled",
              label,
            })),
            ...gone.map((label): FileEvent => ({
              ...base,
              kind: "unlabeled",
              label,
            })),
          ]
        : [
            ...added.map((assignee): FileEvent => ({
              ...base,
              kind: "assigned",
              assignee,
            })),
            ...gone.map((assignee): FileEvent => ({
              ...base,
              kind: "unassigned",
              assignee,
            })),
          ];
    }
    return [];
  });
}

/**
 * An issue file as a row of the Issues list, beside the database's issues: closed when its
 * `state:` is the record's closed state (repo's `is=closed`, Record_.CLOSED_STATE). The list read
 * carries no comment count or schema, so it shows none and no due date; the file's page has both.
 */
export function fileRowOf(f: Record_.File, who: People): Subject {
  const at = f.changed ?? f.added;
  return {
    id: `file:${f.path}`,
    kind: "file",
    diverged: f.diverged,
    title: f.title,
    state: f.state === Record_.CLOSED_STATE ? "closed" : "open",
    column: f.state,
    rank: null,
    assignees: strings(f.front["assignees"]).map((a) => a.replace(/^@/, "")),
    labels: strings(f.front["labels"]),
    author: f.added === null ? null : whoOf(f.added.author, who),
    created: f.added === null ? null : iso(f.added.at),
    updated: at === null ? null : iso(at.at),
    comments: 0,
    due: null,
    past_due: false,
    path: f.path,
    project: f.project,
    branch: f.branch,
    number: null,
  };
}

/** The accounts a page of issue files names (who added them), for one directory batch. */
export const fileRowPeople = (files: readonly Record_.File[]): number[] =>
  files.flatMap((f) =>
    f.added === null || f.added.author.accountId === null
      ? []
      : [f.added.author.accountId],
  );

/**
 * The page's conversation, or null when the file isn't an issue file. `html` holds the comments'
 * bodies rendered, in order (the opening is drawn from the file itself).
 */
export function issueFileOf(
  c: Record_.Conversation,
  who: People,
  html: readonly (string | undefined)[],
): FileConversation | null {
  const f = c.file;
  const keys = c.schema;
  if (f.kind !== "issue" || keys === null) return null;
  const stateValue = f.state ?? first(f.front[keys.state.key]);
  const state = stateValue === keys.state.closed ? "closed" : "open";
  const due = dueOf(f.front[keys.due]);
  const at = f.changed ?? f.added;
  const ch = c.children;
  return {
    subject: {
      id: `file:${f.path}`,
      number: f.number,
      title: f.title,
      state,
      column: stateValue,
      assignees: strings(f.front["assignees"]),
      labels: strings(f.front["labels"]),
      author: f.added === null ? null : whoOf(f.added.author, who),
      created: f.added === null ? null : iso(f.added.at),
      updated: at === null ? "" : iso(at.at),
      comments: c.commentsTotal,
      path: f.path,
      project: f.project,
      branch: f.branch,
      diverged: f.diverged,
      front: Object.fromEntries(
        Object.entries(f.front).map(([k, v]): [string, string | string[]] => [
          k,
          typeof v === "string" ? v : [...v],
        ]),
      ),
      due,
      past_due: state === "open" && due !== null && due < today(),
    },
    entries: [
      entryOf(f, who, undefined),
      ...c.comments.map((x, i) => entryOf(x, who, html[i])),
    ],
    // Newest first, as the page reads them (IssueFile turns them back); repo's history is oldest first.
    events: c.history.flatMap((h) => eventsOf(h, keys, who)).toReversed(),
    // The history reaches the opening when it holds the commit that added the file.
    events_earlier:
      c.history.length > 0 && !c.history.some((h) => h.created)
        ? "dropped"
        : null,
    parent:
      c.parent === null
        ? null
        : {
            path: c.parent.path,
            found: c.parent.found,
            title: c.parent.title,
            state: c.parent.state,
            moved_to: c.parent.movedTo,
          },
    children:
      ch === null
        ? null
        : {
            total: ch.total,
            counts: { ...ch.counts },
            closed: ch.closed,
            items: ch.items.map((k) => ({
              id: `file:${k.path}`,
              title: k.title,
              state: k.state,
              column: k.column,
              assignees: [...k.assignees],
              due: k.due,
            })),
            more: ch.more,
            late: ch.late.map((l) => ({
              id: `file:${l.path}`,
              title: l.title,
              due: l.due,
            })),
            stale: { count: ch.stale.count, paths: [...ch.stale.paths] },
          },
    // Repo reads the first comments; past them, the page says how many more are in the folder.
    count: c.commentsTotal,
    next: c.commentsMore ? "more" : null,
    pending: false,
    viewer: { ...c.viewer },
  };
}
