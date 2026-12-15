// An issue file's page from repo's record (RecordClient.readRecordFile): the Conversation mapped onto
// the FileConversation the page already draws (components/record/IssueFile.astro). Open or closed,
// its due date and its history's events are read by the issue's own schema keys (`schema`), as
// repo's board and children read them. People are account ids, named in one directory batch
// (issueFilePeople, then people()).

import type * as Record_ from "@githost/repo/record";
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
const today = (): string => new Date().toISOString().slice(0, 10);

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

function whoOf(w: Record_.Who, who: People): ConversationWho {
  if (w.accountId === null)
    return { login: null, name: w.name, kind: null, pushed_by: null };
  const u = who(w.accountId);
  return {
    login: u.login,
    name: w.name,
    kind: u.type === "Bot" ? "agent" : "user",
    // Who pushed it isn't on the record's rows; the issue page draws the author only.
    pushed_by: null,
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

/** One history entry's changes as the page's events: state, rank, labels, assignees and title. */
function eventsOf(
  h: Record_.HistoryEntry,
  keys: Record_.IssueKeys,
  who: People,
): FileEvent[] {
  if (h.created) return [];
  const base = { who: whoOf(h.author, who), at: iso(h.at) };
  return Object.entries(h.changed).flatMap(([key, ch]): FileEvent[] => {
    if (key === keys.state.key) {
      const from = first(ch.old);
      const to = first(ch.new);
      if (to === keys.state.closed) return [{ ...base, kind: "closed" }];
      if (from === keys.state.closed)
        return [{ ...base, kind: "reopened", to }];
      return [{ ...base, kind: "moved", from, to }];
    }
    if (key === keys.rank)
      return [
        { ...base, kind: "reordered", from: first(ch.old), to: first(ch.new) },
      ];
    if (key === "title")
      return [
        { ...base, kind: "renamed", from: first(ch.old), to: first(ch.new) },
      ];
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
  const due = first(f.front[keys.due]);
  const at = f.changed ?? f.added;
  const ch = c.children;
  return {
    subject: {
      id: `file:${f.path}`,
      title: f.title,
      state,
      column: stateValue,
      assignees: strings(f.front["assignees"]),
      labels: strings(f.front["labels"]),
      author: f.added === null ? null : whoOf(f.added.author, who),
      created: f.added === null ? null : iso(f.added.at),
      updated: at === null ? "" : iso(at.at),
      comments: c.comments.length,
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
    // Newest first, as the page reads them.
    events: c.history.flatMap((h) => eventsOf(h, keys, who)),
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
    // Repo reads the first comments; past them, the page points at the folder.
    count: c.comments.length,
    next: c.commentsMore ? "more" : null,
    pending: false,
    viewer: { ...c.viewer },
  };
}
