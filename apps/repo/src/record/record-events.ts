// What happened to issue files, as the events an issue in the database has (issues.opened,
// issues.labeled, issues.comment_created, …), so webhooks and register.ts's hooks hear of both
// alike. Worked out by the record pass from a diff of the index, and recorded off it.
//
// Commit by commit: the engine's history says what each commit of the push changed, so each event is
// its own commit's, and its actor is whoever githost saw push that commit (provenance's
// commit_pushes, followed through the rewrites githost made). Never the commit's author line, which
// anyone can write. What history can't say (a subject it cut short, a state key that isn't `state`)
// is the difference left between where it ends and the file as it is.
//
// A commit is one person's act: githost writes each issue, comment or edit made through it as a
// commit of its own, and a commit's row (commit_pushes, keyed by oid) names the one push that brought
// it. So several people's acts never share a commit's standing; where they can't be told apart (a
// branch that moved in ways githost didn't see), it's the mover's, as no writer's (`oneOf`).
//
// Whose act it was decides what hooks hear it: the commit's row points at the act that pushed it, and
// it's passed on as it is. A commit githost didn't see pushed (a fork's) is its pull request's
// opener's, as foreign to them. It's a fact about then: what a hook may do about it is checked when it
// does it.
//
// Nothing here is dropped: the pass queues what it found, EVENTS a message, and each message records
// its own. A rebuild compares nothing, so it raises nothing (its caller tells the hooks so).
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  CodeRecordFile,
  CodeRecordHistoryEntry,
  CodeRecordIssues,
} from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Events from "../events/events.ts";
import { excerptOf } from "../events/excerpt.ts";
import * as RecordEvent from "../events/record.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as RecordPeople from "./record-people.ts";
import * as RecordNumbers from "./record-numbers.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordSql from "./record-sql.ts";
import type * as Record_ from "./record.ts";

/** Events one message records: each is a row, and a few queued rows of its listeners'. */
const EVENTS = 50;
/** Rewrites followed to a commit's original: a rebase of a rebase, and one more. */
const MAX_ORIGINS = 3;
/** Merges into a branch read for whose a commit is; as many, and it's the mover's. */
const MERGES = 50;
const HEADS = "refs/heads/";

/** An event to record, and whose act it was. */
interface Raised {
  readonly event: Events.Def;
  readonly by: Events.By;
}

interface RecordEventsMessage {
  readonly type: "record/events";
  readonly events: readonly Raised[];
}

/** Whose act it was, and whether the words were someone else's (events.ts By.foreign). */
interface Doer {
  readonly actor: Repo.Actor | null;
  readonly act: Acts.Val;
  readonly foreign: boolean;
  /**
   * Whether the change came in a commit pushed with git, whose author line names anyone; false when
   * githost committed it for an act through the API or MCP (the row's `as`), which is theirs alone.
   */
  readonly pushed: boolean;
}

/** An issue file as events compare it. */
interface State {
  readonly closed: boolean;
  readonly labels: readonly string[];
  readonly assignees: readonly string[];
}

type Diff = Extract<CodeRecordIssues, { mode: "diff" }>;
type PresentFile = Exclude<CodeRecordFile, { deleted: true }>;
type FrontValue = string | readonly string[] | null | undefined;

/** A list as front matter writes one: `labels: bug` and `labels: [bug]` alike, each once. */
function labelsIn(v: FrontValue): string[] {
  const list =
    v === undefined || v === null ? [] : typeof v === "string" ? [v] : v;
  return [...new Set(list.map((l) => l.trim()).filter((l) => l !== ""))];
}

const assigneesIn = (v: FrontValue): string[] =>
  v === undefined || v === null ? [] : RecordOps.assigneesOf({ assignees: v });

const firstOf = (v: FrontValue): string | null =>
  typeof v === "string" ? v : (v?.[0] ?? null);

/**
 * Whether a commit came by anything but a push to a branch here (a proposal's): it took no write, so
 * it's heard as a stranger's, unless a hook made it.
 */
const isForeign = (r: ProvenanceSql.CommitPush): boolean =>
  r.ref?.startsWith(HEADS) !== true;

const doerOf = (r: ProvenanceSql.CommitPush): Doer => ({
  actor:
    r.agentId === null ? null : { accountId: r.agentId, ownerId: r.ownerId },
  act: r.act,
  foreign: isForeign(r),
  pushed: r.as !== "issue",
});

const byOf = (d: Doer): Events.By =>
  d.foreign ? { act: d.act.id, foreign: true } : { act: d.act.id };

const standingOf = (d: Doer): Events.Standing =>
  Acts.standingOf(d.act, d.foreign);

/**
 * Who did what each commit brought: the rows of all of them, read once for the diff. `from`: the
 * tip the default branch moved on from (null: unknown); `tip`: where it is.
 *
 * Whoever githost saw push the commit here, followed through the rewrites it made. Else the opener
 * of the pull request that brought it, as foreign to them: they may have opened it with
 * someone else's commits, as they could have with someone else's words. Else whoever moved the
 * branch, which is no writer's act either: the words are nobody's githost knows.
 */
function doersOf(
  sql: SqlStorage,
  shas: readonly string[],
  passed: {
    readonly branch: string;
    readonly from: string | null;
    readonly tip: string;
  },
): (sha: string, branch: string) => Doer {
  const rows = new Map(ProvenanceSql.selectCommitPushes(sql, shas));
  // A merge githost made of a pull request in one commit is the merger's row, over another's words.
  const merges = new Map(
    PullsSql.selectMergedAs(sql, shas)
      .filter((m) => m.headOid !== m.mergedOid)
      .map((m) => [m.mergedOid, m]),
  );
  for (const [oid, r] of ProvenanceSql.selectCommitPushes(sql, [
    ...[...merges.values()].map((m) => m.headOid),
    passed.tip,
  ]))
    rows.set(oid, r);
  for (let i = 0; i < MAX_ORIGINS; i++) {
    const more = [...rows.values()].flatMap((r) =>
      r.origin === null || rows.has(r.origin) ? [] : [r.origin],
    );
    if (more.length === 0) break;
    for (const [oid, r] of ProvenanceSql.selectCommitPushes(sql, more))
      rows.set(oid, r);
  }
  /** The push that brought `sha` here; undefined when githost saw none. */
  const pushOf = (sha: string): ProvenanceSql.CommitPush | undefined => {
    let row = rows.get(sha);
    for (let i = 0; i < MAX_ORIGINS && row !== undefined; i++) {
      if (row.origin === null) break;
      row = rows.get(row.origin);
    }
    return row === undefined || row.origin !== null || row.agentId === null
      ? undefined
      : row;
  };
  /** The opener of the pull request that brought a commit. */
  const openers = (pull: {
    readonly number: number;
    readonly opener: Repo.Actor;
  }): Doer => ({
    actor: pull.opener,
    act: ActsSql.select(sql, PullsSql.selectAct(sql, pull.number)),
    foreign: true,
    pushed: true,
  });
  const branches = new Map<string, Doer>();
  /** Whose a commit of `branch` is that nobody pushed here: its pulls' one opener, or its mover's. */
  const landed = (branch: string): Doer => {
    const had = branches.get(branch);
    if (had !== undefined) return had;
    const since = RefsSql.movedFromAt(
      sql,
      HEADS + branch,
      branch === passed.branch ? passed.from : null,
    );
    const pulls =
      since === null
        ? []
        : PullsSql.selectMergedInto(sql, branch, since, MERGES);
    const [first] = pulls;
    const doer: Doer =
      first !== undefined &&
      pulls.length < MERGES &&
      pulls.every((p) => p.opener.accountId === first.opener.accountId)
        ? openers(first)
        : moverOf(sql, rows, branch, passed);
    branches.set(branch, doer);
    return doer;
  };
  return (sha, branch) => {
    const merge = merges.get(sha);
    const push = pushOf(merge?.headOid ?? sha);
    if (push !== undefined) return doerOf(push);
    if (merge !== undefined)
      return openers({
        number: merge.number,
        opener: { accountId: merge.authorId, ownerId: merge.authorOwnerId },
      });
    const headed =
      sha === "" ? undefined : PullsSql.selectMergedWithHead(sql, sha);
    return headed === undefined ? landed(branch) : openers(headed);
  };
}

/** Whoever last moved `branch`, as foreign to them; a hook's, when the commit it's at is. */
function moverOf(
  sql: SqlStorage,
  rows: ReadonlyMap<string, ProvenanceSql.CommitPush>,
  branch: string,
  passed: { readonly branch: string; readonly tip: string },
): Doer {
  const tip = branch === passed.branch ? rows.get(passed.tip) : undefined;
  const last = RefsSql.lastMover(sql, HEADS + branch);
  return {
    actor: Acts.actorOf(last),
    act: tip !== undefined && tip.act.hook !== null ? tip.act : last,
    foreign: true,
    pushed: tip === undefined || tip.as !== "issue",
  };
}

/**
 * The one who did all of `doers`; more than one, or none: `mover`, as foreign to them. One of them a
 * hook's, and it's that hook's act: what can't be told apart mustn't set a hook off on its own.
 */
function oneOf(doers: readonly Doer[], mover: Doer): Doer {
  const [first] = doers;
  if (
    first !== undefined &&
    doers.every(
      (d) =>
        d.actor?.accountId === first.actor?.accountId &&
        standingOf(d) === standingOf(first),
    )
  )
    return { ...first, pushed: doers.every((d) => d.pushed) };
  const hook = doers.find((d) => d.act.hook !== null);
  return hook === undefined ? mover : { ...mover, act: hook.act };
}

/** Where comment `path` of `issue` was before its issue moved from `from`; itself when it didn't. */
function movedFrom(
  path: string,
  issue: string,
  from: string | undefined,
): string {
  if (from === undefined) return path;
  const name = path.slice(issue.replace(/\.md$/, "").length);
  return from.replace(/\.md$/, "") + name;
}

/** The issue files a diff brought, and the files that are new comments on each. */
interface Subject {
  readonly path: string;
  readonly branch: string;
  /** The file after and before; `now` absent when only its comments changed. */
  readonly now: PresentFile | undefined;
  readonly was: RecordSql.FileRow | undefined;
  readonly comments: Set<string>;
}

/**
 * What `i` did to issue files, oldest first within each. Read before its files are written
 * (`was` is the row they replace); `record` numbers them once they are.
 */
function eventsOf(
  sql: SqlStorage,
  i: Diff,
  /** Issue files the diff moved: new path → old. The same issue: a move is no event. */
  moved: ReadonlyMap<string, string>,
  people: RecordPeople.People,
  priorOf: (path: string) => RecordSql.FileRow | undefined,
  defaultBranch: string,
  /** The tip the index was at before this diff; null: none. */
  from: string | null,
): () => Raised[] {
  const subjects = new Map<string, Subject>();
  const of = (path: string, branch: string | null | undefined): Subject => {
    let s = subjects.get(path);
    if (s === undefined) {
      s = {
        path,
        branch: branch ?? defaultBranch,
        now: i.files.find(
          (f): f is PresentFile =>
            !("deleted" in f) && f.kind === "issue" && f.path === path,
        ),
        was: priorOf(moved.get(path) ?? path),
        comments: new Set(),
      };
      subjects.set(path, s);
    }
    return s;
  };
  for (const f of i.files) {
    if ("deleted" in f) continue;
    if (f.kind === "issue") of(f.path, f.branch);
    else if (
      f.kind === "comment" &&
      f.issue !== undefined &&
      // An edited one is no new one, and a moved issue's comments come with it: one is new when
      // its issue's old folder had none of its name.
      priorOf(f.path) === undefined &&
      priorOf(movedFrom(f.path, f.issue, moved.get(f.issue))) === undefined
    )
      of(f.issue, f.branch).comments.add(f.path);
  }
  // An issue file deleted, not moved: its last row, read while it's there, is what's told of it.
  const movedOff = new Set(moved.values());
  const gone: {
    readonly row: RecordSql.NumberedRow;
    readonly branch: string;
  }[] = i.files.flatMap((f) => {
    if (!("deleted" in f) || f.kind !== "issue" || movedOff.has(f.path))
      return [];
    const row = RecordNumbers.numberedRow(sql, f.path);
    return row === undefined
      ? []
      : [{ row, branch: row.branch ?? defaultBranch }];
  });
  if (subjects.size === 0 && gone.length === 0) return () => [];
  // The engine walks newest first.
  const steps = new Map<string, CodeRecordHistoryEntry[]>();
  for (const e of [...(i.history?.entries ?? [])].reverse()) {
    const had = steps.get(e.subject);
    if (had === undefined) steps.set(e.subject, [e]);
    else had.push(e);
  }
  const doer = doersOf(
    sql,
    [...steps.values()].flatMap((es) => es.map((e) => e.sha)),
    { branch: defaultBranch, from, tip: i.built_from },
  );
  const cut = new Set(i.history?.cut ?? []);
  const folder = RecordOps.issuesFolderOf(sql);
  const keys = new Map<string, Record_.IssueKeys>();
  const keysOf = (project: string): Record_.IssueKeys => {
    let k = keys.get(project);
    if (k === undefined) {
      k = RecordOps.issueKeysOf(sql, project, folder);
      keys.set(project, k);
    }
    return k;
  };
  // Numbers and comment ids are given as the files are written, so events are made after.
  return () => [
    ...[...subjects.values()].flatMap((s) =>
      raisedFor(sql, s, steps.get(s.path) ?? [], {
        cut: cut.has(s.path),
        keys: keysOf(s.now?.project ?? s.was?.project ?? ""),
        // A moved issue was open or closed by its old project's schema.
        wasKeys: keysOf(s.was?.project ?? s.now?.project ?? ""),
        doer: (sha) => doer(sha, s.branch),
        mover: doer("", s.branch),
        account: people.account,
        push: i.built_from,
      }),
    ),
    // History has no entries for a file that's gone: whoever brought the push's tip deleted it.
    ...gone.map(({ row, branch }): Raised => {
      const by = doer(i.built_from, branch);
      return {
        by: byOf(by),
        event: {
          type: "issues.deleted",
          actor: by.actor,
          subject: { kind: "issue", id: String(row.number) },
          payload: {
            title: row.title,
            was: { ...row },
            file: row.path,
            commit: null,
            push: i.built_from,
            pushed: by.pushed,
          },
        },
      };
    }),
  ];
}

interface Told {
  readonly cut: boolean;
  readonly keys: Record_.IssueKeys;
  /** The schema the file was judged by before: its old project's, when it moved between them. */
  readonly wasKeys: Record_.IssueKeys;
  readonly doer: (sha: string) => Doer;
  readonly mover: Doer;
  readonly account: (name: string) => Repo.AccountId | null;
  /** The tip the diff was read at: what every event of one push shares. */
  readonly push: string;
}

function raisedFor(
  sql: SqlStorage,
  s: Subject,
  steps: readonly CodeRecordHistoryEntry[],
  t: Told,
): Raised[] {
  const number = IssuesSql.selectFileNumber(sql, s.path);
  if (number === undefined) return [];
  const out: Raised[] = [];
  const { closed: closedValue, key: stateKey } = t.keys.state;
  const stateOf = (front: Record_.Front | undefined): State => ({
    closed: firstOf(front?.[stateKey]) === closedValue,
    labels: labelsIn(front?.["labels"]),
    assignees: RecordOps.assigneesOf(front),
  });
  const raise = (
    by: Doer,
    type: Events.Type,
    sha: string | null,
    payload: Events.Def["payload"],
    subject: Events.Subject = { kind: "issue", id: String(number) },
  ): void => {
    out.push({
      by: byOf(by),
      event: {
        type,
        actor: by.actor,
        subject,
        // `push`: what a hook's effects are counted over (pushhooks-effects.ts).
        payload: {
          ...payload,
          file: s.path,
          commit: sha,
          push: t.push,
          pushed: by.pushed,
        },
      },
    });
  };
  const wasFront =
    s.was === undefined
      ? undefined
      : (JSON.parse(s.was.front) as Record_.Front);
  let at: State =
    wasFront === undefined
      ? { closed: false, labels: [], assignees: [] }
      : {
          ...stateOf(wasFront),
          closed:
            firstOf(wasFront[t.wasKeys.state.key]) === t.wasKeys.state.closed,
        };
  let opened = s.was !== undefined;
  let edited = false;
  const heard = new Set<string>();

  const open = (by: Doer, sha: string | null): void => {
    if (opened || s.now === undefined) return;
    opened = true;
    raise(by, "issues.opened", sha, { title: s.now.title });
  };
  /** Move to `to`, an event for each thing that changes. */
  const move = (by: Doer, sha: string | null, to: State): void => {
    for (const name of at.labels)
      if (!to.labels.includes(name))
        raise(by, "issues.unlabeled", sha, { label: labelOf(name) });
    for (const name of to.labels)
      if (!at.labels.includes(name))
        raise(by, "issues.labeled", sha, { label: labelOf(name) });
    for (const name of at.assignees)
      if (!to.assignees.includes(name)) {
        const id = t.account(name);
        if (id !== null) raise(by, "issues.unassigned", sha, { assignee: id });
      }
    for (const name of to.assignees)
      if (!at.assignees.includes(name)) {
        const id = t.account(name);
        if (id !== null) raise(by, "issues.assigned", sha, { assignee: id });
      }
    if (at.closed !== to.closed)
      raise(by, to.closed ? "issues.closed" : "issues.reopened", sha, {});
    at = to;
  };
  const comment = (by: Doer, sha: string | null, path: string): void => {
    const row = RecordSql.selectListed(sql, path);
    if (heard.has(path) || !s.comments.has(path) || row === undefined) return;
    heard.add(path);
    if (row.comment_id === null) return;
    raise(
      by,
      "issues.comment_created",
      sha,
      { issue: number, isPull: false, excerpt: excerptOf(row.body) },
      { kind: "issue-comment", id: String(row.comment_id) },
    );
  };

  for (const e of steps) {
    const by = t.doer(e.sha);
    if (s.now !== undefined) {
      const fresh = !opened;
      if (e.created) open(by, e.sha);
      if (opened) {
        if (e.body && !fresh && !e.created) {
          edited = true;
          raise(by, "issues.edited", e.sha, {});
        }
        // Each commit's own change, over where the issue stood: two branches' commits are both kept.
        const { labels, assignees, state } = e.changed;
        move(by, e.sha, {
          labels:
            labels === undefined
              ? at.labels
              : changed(at.labels, labelsIn(labels.old), labelsIn(labels.new)),
          assignees:
            assignees === undefined
              ? at.assignees
              : changed(
                  at.assignees,
                  assigneesIn(assignees.old),
                  assigneesIn(assignees.new),
                ),
          closed:
            state === undefined || stateKey !== "state"
              ? at.closed
              : firstOf(state.new) === closedValue,
        });
      }
    }
    for (const path of e.comments) comment(by, e.sha, path);
  }
  // What's left is what history couldn't say: told as its commits' one doer, when it has one.
  const rest = t.cut
    ? t.mover
    : oneOf(
        steps.map((e) => t.doer(e.sha)),
        t.mover,
      );
  if (s.now !== undefined) {
    open(rest, null);
    // A title kept in front matter is no history key, so its change is told here; text that
    // history cut short too.
    if (
      !edited &&
      s.was !== undefined &&
      (s.was.title !== s.now.title || (t.cut && s.was.body !== s.now.body))
    )
      raise(rest, "issues.edited", null, {});
    move(rest, null, stateOf(s.now.front));
  }
  for (const path of s.comments) comment(rest, null, path);
  return out;
}

/** A file's label has the repository's color when it has one of that name; this is the rest's. */
const labelOf = (name: string): Events.Json => ({ name, color: "ededed" });

/** `have`, with what a commit took from `was` gone and what it added in `now` there. */
function changed(
  have: readonly string[],
  was: readonly string[],
  now: readonly string[],
): string[] {
  return [
    ...have.filter((x) => now.includes(x) || !was.includes(x)),
    ...now.filter((x) => !was.includes(x) && !have.includes(x)),
  ];
}

/** Queue `raised`, EVENTS a message, in the order they happened: in the pass's transaction. */
function queue(sql: SqlStorage, raised: readonly Raised[], now: number): void {
  for (let i = 0; i < raised.length; i += EVENTS)
    QueueSql.enqueue<RecordEventsMessage>(
      sql,
      { type: "record/events", events: raised.slice(i, i + EVENTS) },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

/** record/events: each through the one recorder, all in one transaction. Local. */
async function receive(
  context: Repo.Context,
  m: RecordEventsMessage,
): Promise<void> {
  const now = Date.now();
  context.storage.transactionSync(() => {
    for (const { event, by } of m.events)
      RecordEvent.event(context, event, now, by);
  });
}

export type { RecordEventsMessage as Message, Raised };
export { eventsOf, isForeign, queue, receive };
