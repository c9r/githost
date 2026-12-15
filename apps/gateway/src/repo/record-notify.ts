// What the record pass tells people about issue files (docs/api/record.md "Notifications from
// issue files"; program projects/notify/notebooks/core.md "record-pass reasons"), and what a push
// did, in sum (`githost.record`, the Overview's "moved 4 issues, asked 1 decision").
//
// A diff (repo/record.ts applyIssues) snapshots what it is about to change (`notifyBefore`), applies
// itself, then compares (`notifyAfter`), and appends events to the outbox (events/emit.ts) inside the
// same transaction. Local SQL only: the record's turn makes no subrequest more, and the events leave
// with the alarm's next flush (one sendBatch). A rebuild tells no one: it isn't a change.
//
// Each changed issue file is one event, its subject `File` (thread `repo|File|<path>`):
// - an assignee added or removed: reason `assign`, their own facet `assigned` 1/0;
// - its body or comment count changed: its assignees, `assign` (`comment` for a new comment), the
//   subject's facets `body` (a digest) and `comments`;
// - a login or `@org/team` its body or a comment file names that it didn't before: `mention`,
//   `team_mention` (notify resolves a bare name in the owner's repository to the owner's agent);
// - closed (or reopened): `goal_closed` to each assignee's confirmer, facet `state`: who assigned
//   them (assigned_by), else who filed the issue, else the parent's first assignee, else no one;
//   a reopen tells them as `state_change`, the same facet;
//   never that assignee, and each confirmer once.
// - A column whose top card changed: `next` to the new top's assignees (`top` 1, was 0) and the old
//   top's (`top` 0, was 1), one event per card. A column is a project's own state value, ordered as
//   its board orders (rank as a number, then path), the closed value aside.
// Every changed issue and column is told: a diff names at most MAX_FILES (500) files (engine
// record/issues.rs; past that the pass is a rebuild, which tells no one), so at most 500 issues
// and 2 columns each (where it was, where it is). NOTIFY_ISSUES and NOTIFY_COLUMNS state that.
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  actorOf,
  emit,
  type EventActor,
  type FacetChange,
  type NotifySpec,
} from "../events/emit";
import {
  MAX_TEAM_MENTIONS,
  peopleMentions,
  teamMentions,
} from "../issues/store";
import type { Front, RawIssueFile } from "./record";
import { type Choices, choicesOf } from "../issues/reach";

/** A diff's files, at most (the engine's record/issues.rs MAX_FILES). */
export const DIFF_FILES = 500;
/** Issues one pass tells people about, at most: every one a diff can name. */
export const NOTIFY_ISSUES = DIFF_FILES;
/** Columns whose top one pass compares, at most: each told issue's old and new column. */
export const NOTIFY_COLUMNS = 2 * NOTIFY_ISSUES;
/** Paths a push's tallies name, at most (the engine's `notes` names as many). */
const TALLY_PATHS = 5;

/** The engine's notes on a diff (record/issues.rs notes): Markdown written outside the folders. */
export type Notes = { count: number; paths: string[]; truncated: boolean };

type Row = {
  project: string;
  kind: string;
  title: string;
  front: Front;
  body: string;
  assigned_by: Record<string, string | null>;
  asked_sha: string | null;
  asked_login: string | null;
  parent: string | null;
  /** A decision's newest commit that grew its "## Feedback" (absent in a note from before it was kept). */
  feedback_sha?: string | null | undefined;
};

export type Snapshot = {
  /** Every file the diff touches, as the index held it (undefined: new). */
  rows: Map<string, Row | undefined>;
  /** The issues told about (≤ NOTIFY_ISSUES), with their comment counts before. */
  told: Map<string, number>;
  /** Each column compared (≤ NOTIFY_COLUMNS), `project\0value`, and its top card before. */
  tops: Map<string, string | null>;
};

const KEY = /^[A-Za-z0-9_-]{1,64}$/;

/** A front-matter value's first item (a list's, or the value). */
const first = (v: string | string[] | undefined): string | undefined =>
  typeof v === "string" ? v : v?.[0];
const list = (v: string | string[] | undefined): string[] =>
  v === undefined ? [] : typeof v === "string" ? [v] : v;
/** An assignee as front matter names one: case aside, a leading "@" allowed. */
const loginOf = (a: string): string => a.replace(/^@/, "");

/** FNV-1a, 32 bits, as hex (issues/store.ts digest): a long value's stand-in in a facet. */
function digest(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function rowOf(sql: SqlStorage, path: string): Row | undefined {
  const r = sql
    .exec<{
      project: string;
      kind: string;
      title: string;
      front: string;
      body: string | null;
      assigned_by: string | null;
      asked_sha: string | null;
      asked_author: string | null;
      parent: string | null;
      feedback_sha: string | null;
    }>(
      "SELECT project, kind, title, front, body, assigned_by, asked_sha, asked_author, parent, feedback_sha FROM record_issues WHERE path = ?",
      path,
    )
    .toArray()[0];
  if (r === undefined) return undefined;
  const author =
    r.asked_author === null
      ? null
      : (JSON.parse(r.asked_author) as { login?: string | null }).login;
  return {
    project: r.project,
    kind: r.kind,
    title: r.title,
    front: JSON.parse(r.front) as Front,
    body: r.body ?? "",
    assigned_by:
      r.assigned_by === null
        ? {}
        : (JSON.parse(r.assigned_by) as Record<string, string | null>),
    asked_sha: r.asked_sha,
    asked_login: author ?? null,
    parent: r.parent,
    feedback_sha: r.feedback_sha,
  };
}

// githost's own commits are in the index at once (record.ts noteCommitted, read-your-writes), so
// the diff that reads them later would find nothing changed. A note keeps what the index held
// before it, once a path until a diff reads it: `notify_was:<path>` in meta, {row, comments}, row
// null for a file that wasn't there. The diff compares against it and clears it; a rebuild clears
// them all.
const WAS = "notify_was:";
type Was = { row: Row | null; comments: number };

function wasOf(sql: SqlStorage, path: string): Was | undefined {
  const v = sql
    .exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", WAS + path)
    .toArray()[0]?.v;
  return v === undefined ? undefined : (JSON.parse(v) as Was);
}

/** Before githost's own commit notes `path` (an issue file, or `issue`'s comment): what was there. */
export function noteWas(sql: SqlStorage, path: string): void {
  sql.exec(
    "INSERT OR IGNORE INTO meta (k, v) VALUES (?, ?)",
    WAS + path,
    JSON.stringify({
      row: rowOf(sql, path) ?? null,
      comments: comments(sql, path),
    } satisfies Was),
  );
}

/** A rebuild: every note's before is moot. */
export function clearWas(sql: SqlStorage): void {
  sql.exec("DELETE FROM meta WHERE k >= ? AND k < ?", WAS, `${WAS}\uffff`);
}

/** The issue files' state key and closed value, per project (record.ts issueKeys). */
type Keys = (project: string) => {
  column: string;
  closed: string | null;
  order: string;
};

const comments = (sql: SqlStorage, issue: string): number =>
  sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM record_issues WHERE kind = 'comment' AND issue = ?",
      issue,
    )
    .one().n;

/** A column's top card: its project's own issues with that state value, as its board orders them. */
function topOf(
  sql: SqlStorage,
  numeric: (x: string) => string,
  column: string,
  project: string,
  value: string,
  order: string,
): string | null {
  if (!KEY.test(column) || !KEY.test(order)) return null;
  const v = (k: string) =>
    `CAST(COALESCE(json_extract(front, '$."${k}"[0]'), json_extract(front, '$."${k}"')) AS TEXT)`;
  return (
    sql
      .exec<{ path: string }>(
        `SELECT path FROM (SELECT path, ${v(order)} AS rnk FROM record_issues
           WHERE kind = 'issue' AND project = ? AND ${v(column)} = ?)
         ORDER BY (CASE WHEN rnk IS NOT NULL AND ${numeric("rnk")} THEN CAST(rnk AS REAL) END) IS NULL,
           CASE WHEN rnk IS NOT NULL AND ${numeric("rnk")} THEN CAST(rnk AS REAL) END, path
         LIMIT 1`,
        project,
        value,
      )
      .toArray()[0]?.path ?? null
  );
}

/** The columns an issue sits in before or after: `project\0value`, open values only. */
function columnsOf(
  keys: Keys,
  project: string,
  front: Front | undefined,
): string[] {
  if (front === undefined) return [];
  const k = keys(project);
  const v = first(front[k.column]);
  return v === undefined || v === "" || v === k.closed
    ? []
    : [`${project}\u0000${v}`];
}

/** What the diff is about to change, read before it does (inside its transaction). */
export function notifyBefore(
  sql: SqlStorage,
  files: readonly RawIssueFile[],
  keys: Keys,
  numeric: (x: string) => string,
): Snapshot {
  const rows = new Map<string, Row | undefined>();
  const was = new Map<string, Was>();
  const before = (path: string): Row | undefined => {
    const w = wasOf(sql, path);
    if (w !== undefined) was.set(path, w);
    return w !== undefined ? (w.row ?? undefined) : rowOf(sql, path);
  };
  for (const f of files) rows.set(f.path, before(f.path));
  // The issues told about: each changed issue file, and each issue a new comment is on.
  const issues = new Set<string>();
  for (const f of files) {
    if (f.kind === "issue" && !("deleted" in f)) issues.add(f.path);
    if (
      f.kind === "comment" &&
      !("deleted" in f) &&
      rows.get(f.path) === undefined
    )
      issues.add(f.issue);
  }
  const told = new Map<string, number>();
  for (const p of Array.from(issues).sort().slice(0, NOTIFY_ISSUES)) {
    // An issue told of only for its comments: its own row as it was, kept beside the files'.
    if (!rows.has(p)) {
      const w = wasOf(sql, p);
      if (w !== undefined) {
        was.set(p, w);
        rows.set(p, w.row ?? undefined);
      }
    }
    told.set(p, was.get(p)?.comments ?? comments(sql, p));
  }
  // Read now: the notes' befores go, whether or not this pass tells of them.
  for (const p of new Set([...files.map((f) => f.path), ...issues]))
    sql.exec("DELETE FROM meta WHERE k = ?", WAS + p);
  // Columns: where each told issue was and will be.
  const cols = new Set<string>();
  for (const p of told.keys()) {
    const old = rows.get(p) ?? rowOf(sql, p);
    const f = files.find((x) => x.path === p);
    const now = f !== undefined && "front" in f ? f.front : undefined;
    const project = f?.project ?? old?.project ?? "";
    for (const c of [
      ...columnsOf(keys, old?.project ?? project, old?.front),
      ...columnsOf(keys, project, now),
    ])
      cols.add(c);
  }
  const tops = new Map<string, string | null>();
  for (const c of Array.from(cols).sort().slice(0, NOTIFY_COLUMNS)) {
    const [project = "", value = ""] = c.split("\u0000");
    const k = keys(project);
    tops.set(c, topOf(sql, numeric, k.column, project, value, k.order));
  }
  return { rows, told, tops };
}

type Participant = NotifySpec["participants"][number];

/** One participant per login: the strongest reason, their own facets merged. */
function addTo(
  out: Map<string, Participant>,
  login: string,
  reason: Participant["reason"],
  state: FacetChange | undefined,
): void {
  const rank = (r: Participant["reason"]) =>
    [
      "decision",
      "assign",
      "goal_closed",
      "state_change",
      "next",
      "comment",
      "mention",
      "team_mention",
    ].indexOf(r);
  const key = login.toLowerCase();
  const had = out.get(key);
  const merged: FacetChange | undefined =
    state === undefined
      ? had?.state
      : {
          now: { ...had?.state?.now, ...state.now },
          was: { ...had?.state?.was, ...state.was },
        };
  out.set(key, {
    login,
    reason:
      had !== undefined && rank(had.reason) <= rank(reason)
        ? had.reason
        : reason,
    ...(merged !== undefined ? { state: merged } : {}),
    ...(had?.reach !== undefined ? { reach: had.reach } : {}),
  });
}

/** A comment file's judged reach (file_comment_ids.reach, issues/reach.ts): none when it has no id or chose nothing. DO-local. */
function fileCommentReach(sql: SqlStorage, path: string): Choices {
  return choicesOf(
    sql
      .exec<{ reach: string | null }>(
        "SELECT reach FROM file_comment_ids WHERE path = ?",
        path,
      )
      .toArray()[0]?.reach,
  );
}

/** Who filed an issue: the agent that pushed its adding commit, else its author's login. */
function filerOf(sql: SqlStorage, row: Row): string | null {
  const pushed =
    row.asked_sha === null
      ? undefined
      : sql
          .exec<{ agent: string }>(
            "SELECT agent FROM commit_pushes WHERE oid = ? LIMIT 1",
            row.asked_sha,
          )
          .toArray()[0]?.agent;
  return pushed ?? row.asked_login;
}

/** An agent as an event's actor, from the push log (kind and id when it holds them). */
function actorFor(sql: SqlStorage, login: string): EventActor {
  const r = sql
    .exec<{ kind: string | null; agent_id: number | null }>(
      "SELECT kind, agent_id FROM ref_log WHERE agent = ? ORDER BY seq DESC LIMIT 1",
      login,
    )
    .toArray()[0];
  return actorOf(login, r?.kind ?? "agent", r?.agent_id ?? null);
}

/** The tallies of one push, for `githost.record`. */
export type Tallies = {
  issues: {
    opened: number;
    moved: number;
    closed: number;
    assigned: number;
    commented: number;
  };
  decisions: { asked: number; answered: number };
  notes: number;
  paths: string[];
};

/**
 * After the diff: the events for what changed (inside its transaction). `pusher` is who pushed
 * on a file's branch when one agent did (record.ts soloPusher), else null: the events then name
 * the repository's own actor, `githost`, and the push's tallies aren't sent (no one to sum them for).
 */
export function notifyAfter(
  sql: SqlStorage,
  snap: Snapshot,
  files: readonly RawIssueFile[],
  notes: Notes | undefined,
  repo: string,
  keys: Keys,
  numeric: (x: string) => string,
  pusher: (branch: string | null) => string | null,
  at: number,
): void {
  const actors = new Map<string, EventActor>();
  const actor = (branch: string | null): EventActor => {
    const login = pusher(branch);
    if (login === null) return actorOf("githost", "app");
    let a = actors.get(login);
    if (a === undefined) actors.set(login, (a = actorFor(sql, login)));
    return a;
  };
  // An issue file is an issue: once it has its number (repo/record.ts numberFile, given when it's
  // first indexed, before this runs), its page is the issue's, and the Inbox row and the push say
  // and open "Issue #N" as for any issue. A decision file, never numbered, opens as the file.
  // (The subject keeps no `number`: its thread and slot stay keyed by path.)
  const url = (path: string) => {
    const n = sql
      .exec<{ number: number }>(
        "SELECT number FROM file_numbers WHERE path = ?",
        path,
      )
      .toArray()[0]?.number;
    return n !== undefined
      ? `/${repo}/issues/${String(n)}`
      : `/${repo}/blob?path=${encodeURIComponent(path)}`;
  };
  const send = (
    path: string,
    row: Row,
    by: EventActor,
    action: string,
    participants: Map<string, Participant>,
    state: FacetChange | undefined,
  ) => {
    // The actor's own change is no news to them (the consumer's rule); nobody left, no event.
    if (participants.size === 0) return;
    emit(sql, {
      type: "githost.issue_file",
      action,
      actor: by,
      payload: { path, title: row.title, project: row.project },
      notify: {
        subject: { type: "File", path, title: row.title, url: url(path) },
        participants: Array.from(participants.values()),
        ...(state !== undefined ? { state } : {}),
      },
      at,
    });
  };

  // The issues told about: each one's event.
  for (const [path, before] of snap.told) {
    const now = rowOf(sql, path);
    if (now === undefined || now.kind !== "issue") continue;
    const old = snap.rows.get(path) ?? (snap.rows.has(path) ? undefined : now);
    const k = keys(now.project);
    const nowList = list(now.front["assignees"]).map(loginOf);
    const wasList =
      old === undefined ? [] : list(old.front["assignees"]).map(loginOf);
    const lower = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase()));
    const [isNow, wasSet] = [lower(nowList), lower(wasList)];
    const people = new Map<string, Participant>();
    for (const a of nowList)
      if (!wasSet.has(a.toLowerCase()))
        addTo(people, a, "assign", {
          now: { assigned: "1" },
          was: { assigned: "0" },
        });
    for (const a of wasList)
      if (!isNow.has(a.toLowerCase()))
        addTo(people, a, "assign", {
          now: { assigned: "0" },
          was: { assigned: "1" },
        });
    const count = comments(sql, path);
    const bodyNow = digest(now.body);
    const bodyWas = old === undefined ? bodyNow : digest(old.body);
    const talked = count > before;
    if (old !== undefined && (talked || bodyNow !== bodyWas))
      for (const a of nowList)
        if (wasSet.has(a.toLowerCase()))
          addTo(people, a, talked ? "comment" : "assign", undefined);
    // Closed or reopened: each assignee's confirmer.
    const closedOf = (r: Row | undefined) =>
      r !== undefined &&
      k.closed !== null &&
      first(r.front[k.column]) === k.closed;
    const [isClosed, wasClosed] = [closedOf(now), closedOf(old)];
    if (old !== undefined && isClosed !== wasClosed) {
      const filer = filerOf(sql, now);
      const parentAssignees =
        now.parent === null
          ? []
          : list(rowOf(sql, now.parent)?.front["assignees"]).map(loginOf);
      const state = {
        now: { state: isClosed ? "closed" : "open" },
        was: { state: wasClosed ? "closed" : "open" },
      };
      for (const a of nowList) {
        const self = (x: string | null | undefined) =>
          x === null || x === undefined || x.toLowerCase() === a.toLowerCase();
        const by = now.assigned_by[a.toLowerCase()];
        const confirmer = !self(by)
          ? by
          : !self(filer)
            ? filer
            : parentAssignees.find((p) => !self(p));
        if (confirmer !== null && confirmer !== undefined)
          // A reopen isn't a goal to confirm: it says so under its own reason (the same facet, so a
          // close and a reopen inside one settle still net to nothing).
          addTo(
            people,
            confirmer,
            isClosed ? "goal_closed" : "state_change",
            state,
          );
      }
    }
    // Mentions, as a database issue's (issues/store.ts record): each login and `@org/team` the
    // body or a comment file on it names that it didn't before. notify resolves them: a bare
    // `@name` in the owner's repository is the owner's agent of that name, `@owner/name` the agent.
    // A comment file written through githost carries its commenter's judged reach (issues/reach.ts,
    // kept with its id): each mention it chose for is told how to hear it.
    const said: [string, string, Choices][] = [[old?.body ?? "", now.body, {}]];
    for (const c of files)
      if (c.kind === "comment" && c.issue === path)
        said.push([
          snap.rows.get(c.path)?.body ?? "",
          c.body,
          // New only: an edit's added mention is sent, never woken (DESIGN.md).
          snap.rows.get(c.path) === undefined
            ? fileCommentReach(sql, c.path)
            : {},
        ]);
    let teams = 0;
    for (const [was, is, reach] of said) {
      const had = new Set(peopleMentions(was).map((l) => l.toLowerCase()));
      for (const m of peopleMentions(is))
        if (!had.has(m.toLowerCase())) {
          addTo(people, m, "mention", undefined);
          const choice = reach[m.toLowerCase()];
          const p = people.get(m.toLowerCase());
          if (choice !== undefined && p !== undefined) p.reach = choice;
        }
      const hadTeams = new Set(teamMentions(was));
      for (const t of teamMentions(is))
        // A database issue's bound, for the whole event: each team is ≤ 50 members in notify.
        if (!hadTeams.has(t) && teams < MAX_TEAM_MENTIONS) {
          teams++;
          addTo(people, t, "team_mention", undefined);
        }
    }
    const f = files.find((x) => x.path === path);
    const branch = f !== undefined && "branch" in f ? (f.branch ?? null) : null;
    send(
      path,
      now,
      actor(branch),
      old === undefined ? "opened" : "changed",
      people,
      {
        now: { body: bodyNow, comments: String(count) },
        was: { body: bodyWas, comments: String(before) },
      },
    );
  }

  // Decision files: who `for:` asks, as it changes (own facet `asked`), and their asker (who filed
  // it) when it's decided or gets feedback. The subject's text (facet `body`) folds a rewording.
  const decisionPaths = files
    // A deleted decision tells no one, deliberately: its people lose a question, not a task, and
    // the Overview's list (Inbox.feed) drops it.
    .filter((f) => f.kind === "decision" && !("deleted" in f))
    .map((f) => f.path)
    .sort()
    .slice(0, NOTIFY_ISSUES);
  for (const path of decisionPaths) {
    const now = rowOf(sql, path);
    if (now === undefined || now.kind !== "decision") continue;
    // As the issues loop: a path the snapshot never saw is unchanged, not new.
    const old = snap.rows.get(path) ?? (snap.rows.has(path) ? undefined : now);
    const decided = (r: Row | undefined) =>
      r !== undefined && (first(r.front["decided"]) ?? "") !== "";
    const askedOf = (r: Row | undefined) =>
      r === undefined || decided(r)
        ? new Map<string, string>()
        : new Map(
            list(r.front["for"])
              .map(loginOf)
              .map((l) => [l.toLowerCase(), l] as const),
          );
    const [askedNow, askedWas] = [askedOf(now), askedOf(old)];
    const bodyNow = digest(now.body);
    const bodyWas = old === undefined ? bodyNow : digest(old.body);
    const people = new Map<string, Participant>();
    for (const [k, login] of new Map([...askedWas, ...askedNow])) {
      const [n, w] = [askedNow.has(k), askedWas.has(k)];
      if (n !== w)
        addTo(people, login, "decision", {
          now: { asked: n ? "1" : "0" },
          was: { asked: w ? "1" : "0" },
        });
      else if (n && bodyNow !== bodyWas)
        addTo(people, login, "decision", undefined);
    }
    const asker = filerOf(sql, now);
    if (asker !== null && old !== undefined) {
      if (decided(now) !== decided(old))
        addTo(people, asker, "state_change", {
          now: { state: decided(now) ? "decided" : "open" },
          was: { state: decided(old) ? "decided" : "open" },
        });
      const [fbNow, fbWas] = [now.feedback_sha ?? "", old.feedback_sha ?? ""];
      if (fbNow !== fbWas)
        addTo(people, asker, "comment", {
          now: { feedback: fbNow },
          was: { feedback: fbWas },
        });
    }
    send(
      path,
      now,
      actor(null),
      old === undefined ? "asked" : "changed",
      people,
      {
        now: { body: bodyNow },
        was: { body: bodyWas },
      },
    );
  }

  // The columns whose top changed: each card's assignees, once a card.
  const cards = new Map<string, Map<string, Participant>>();
  for (const [c, before] of snap.tops) {
    const [project = "", value = ""] = c.split("\u0000");
    const k = keys(project);
    const after = topOf(sql, numeric, k.column, project, value, k.order);
    if (after === before) continue;
    for (const [path, top] of [
      [after, "1"],
      [before, "0"],
    ] as const) {
      if (path === null) continue;
      const row = rowOf(sql, path);
      if (row === undefined) continue;
      let people = cards.get(path);
      if (people === undefined)
        cards.set(path, (people = new Map<string, Participant>()));
      for (const a of list(row.front["assignees"]).map(loginOf))
        addTo(people, a, "next", {
          now: { top },
          was: { top: top === "1" ? "0" : "1" },
        });
    }
  }
  for (const [path, people] of cards) {
    const row = rowOf(sql, path);
    if (row === undefined) continue;
    send(path, row, actor(null), "next", people, undefined);
  }

  // The push in sum: issues opened, moved, closed, assigned and commented; decisions asked and
  // answered; notes written. Every file the diff carries, not only those told about.
  const by = pusher(null);
  if (by === null) return;
  const t: Tallies = {
    issues: { opened: 0, moved: 0, closed: 0, assigned: 0, commented: 0 },
    decisions: { asked: 0, answered: 0 },
    notes: notes?.count ?? 0,
    paths: [],
  };
  const paths: string[] = [];
  for (const f of files) {
    if ("deleted" in f) continue;
    const old = snap.rows.get(f.path);
    if (f.kind === "comment") {
      if (old === undefined) {
        t.issues.commented++;
        paths.push(f.path);
      }
      continue;
    }
    if (f.kind === "decision") {
      const decided = (fr: Front | undefined) =>
        (first(fr?.["decided"]) ?? "") !== "";
      if (old === undefined && !decided(f.front)) t.decisions.asked++;
      else if (old !== undefined && !decided(old.front) && decided(f.front))
        t.decisions.answered++;
      else continue;
      paths.push(f.path);
      continue;
    }
    const k = keys(f.project);
    const col = (fr: Front | undefined) =>
      fr === undefined ? undefined : first(fr[k.column]);
    const [now, was] = [col(f.front), col(old?.front)];
    const added = list(f.front["assignees"]).filter(
      (a) =>
        !list(old?.front["assignees"])
          .map((x) => loginOf(x).toLowerCase())
          .includes(loginOf(a).toLowerCase()),
    ).length;
    t.issues.assigned += added;
    if (old === undefined) t.issues.opened++;
    else if (now !== was && k.closed !== null && now === k.closed)
      t.issues.closed++;
    else if (now !== was) t.issues.moved++;
    else if (added === 0) continue;
    paths.push(f.path);
  }
  t.paths = [...paths.sort(), ...(notes?.paths ?? [])].slice(0, TALLY_PATHS);
  const total =
    Object.values(t.issues).reduce((a, b) => a + b, 0) +
    t.decisions.asked +
    t.decisions.answered +
    t.notes;
  if (total === 0) return;
  emit(sql, {
    type: "githost.record",
    actor: actor(null),
    payload: t,
    at,
  });
}
