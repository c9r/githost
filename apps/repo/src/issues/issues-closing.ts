// "Closes #n" (the gateway's issues/refs.ts and pulls consumer's commitRefs, ported): when the
// default branch moves, the commits it gained close the issues their messages name with a closing
// keyword ("Fixes #3, closes #4"), and a merged pull whose merge commit is among them closes what
// its body names, and, squashed, what its own commits name (issues/pull-closes: they never reach
// the branch). Only this repository's issues (`#n`, or `owner/name#n` naming this one), never a
// pull request; the closer is credited: the pull's merger, else whoever moved the branch. Any other
// issue or pull request here that a message names gets a `referenced` event with the commit.
//
// RefsOps.applyRefs arms it in the move's transaction (armClosing): a range `old..new` for its pusher
// (issue_closing). While the newest range is the same pusher's and no step has begun reading it, a
// push widens it rather than making a second. Each issues/closes step reads one page of `new ^old`
// (the engine's log, at most CLOSING_PAGE commits, so a force-push reads only what's new and a long
// push never grows one step), closes locally, and enqueues the next or ends. The next page walks
// from the page's frontier (the parents it didn't reach, and the starts it didn't get to) with
// `old` still hidden, so no page re-walks the ones before it. A step takes at most CLOSES_PER_STEP
// references, closing or not, oldest commit first; the rest of the page is the next step's (the same page read
// again, the handled commits skipped). Subrequests per step: the engine 1, the directory 1 when
// a commit names an `owner/name#n` (to know this repository's owner's login), and canStill 2 when an
// issue it closes is an item of a folder's Project (the path rule: heldOpen).
//
// Must not be lost: a failed read is counted and tried again later, backing off to hourly, and the
// range is kept. It's dropped, logged, only when the engine says the read itself is wrong (400 or
// 404), or when reads have failed for CLOSING_GIVE_UP_MS: by then its commits are gone (a force-push
// collected), not the engine briefly down.
import { canStill } from "../repo/can.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { CodeEngineCommit } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import * as ProjectItemsSql from "../project-items/project-items-sql.ts";
import { type PathGate } from "../repo/path-gate.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as RecordActor from "../record/record-actor.ts";
import * as Record_ from "../record/record.ts";
import { recorded } from "../repo/acting.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesSql from "./issues-sql.ts";
import * as IssuesRefs from "./issues-refs.ts";
import type * as Issues from "./issues.ts";

/** Commits one step reads. */
const CLOSING_PAGE = 100;
/** References one step takes, closing or not, at most (each a few reads and writes in its transaction). */
const CLOSES_PER_STEP = 100;
/** References one text names that are read, at most: one commit always fits a step. */
const CLOSING_REFS = 50;
/** Starts one page walks from, at most; the rest of the frontier waits for the pages after. */
const CLOSING_STARTS = 256;
/** The frontier a range keeps, at most: past it (thousands of merged branches) the rest is cut, logged. */
const CLOSING_FRONTIER = 10_000;
/** A failed read is tried again this much later, doubling to CLOSING_RETRY_MAX_MS. */
const CLOSING_RETRY_MS = 60_000;
const CLOSING_RETRY_MAX_MS = 60 * 60_000;
/** Reads failing this long drop the range. */
const CLOSING_GIVE_UP_MS = 2 * 24 * 60 * 60_000;
/**
 * A squashed pull's own commits read for closing keywords, at most: the engine's REBASE_LIMIT
 * (merge.rs), the most commits a merge of a pull ever replays. Past it the rest aren't read, logged
 * (docs/api/pulls.md says so).
 */
const PULL_COMMITS_MAX = 5_000;

/** A closing reference: `#n` (repo null) or `owner/name#n`. */
interface ClosingRef {
  readonly repo: string | null;
  readonly number: number;
}

const CLOSING =
  /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\b:?\s+((?:[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})?#\d{1,9})\b/gi;

/** Text outside code: fenced blocks and inline spans are ignored, as GitHub does. */
function prose(text: string | null): string {
  return (text ?? "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

/** The references a closing keyword names ("Fixes #3, closes #4" → 3, 4), once each. */
function closingReferences(text: string | null): ClosingRef[] {
  const out = new Map<string, ClosingRef>();
  for (const m of prose(text).matchAll(CLOSING)) {
    const ref = m[1];
    if (ref === undefined) continue;
    const hash = ref.indexOf("#");
    const repo = ref.slice(0, hash);
    const number = Number(ref.slice(hash + 1));
    if (!(number > 0)) continue;
    const key = repo.toLowerCase() + "#" + String(number);
    if (!out.has(key))
      out.set(key, { repo: repo === "" ? null : repo, number });
    if (out.size >= CLOSING_REFS) break;
  }
  return [...out.values()];
}

interface ClosesMessage {
  readonly type: "issues/closes";
  /** The issue_closing range. */
  readonly id: number;
}

/**
 * A squash-merged pull's own commits, read for closing keywords a page a step (pullClosesStep): its
 * squash commit carries only its title and description, so "Fixes #n" in a commit of the pull would
 * otherwise never be read. Queued by the closing pass as it meets the squash commit.
 */
interface PullClosesMessage {
  readonly type: "issues/pull-closes";
  readonly number: number;
  /** The squash commit: each closed event's commit_id. */
  readonly oid: Repo.Oid;
  /** What it was squashed onto (its first parent): hidden from the walk, so only the pull's own are read. */
  readonly onto: Repo.Oid;
  /** The pull's head as it merged: the walk's first start. */
  readonly head: Repo.Oid;
  /** The merge (acts), credited with what it closes, as for the pull's description. */
  readonly act: Acts.Id;
  /** Where the next page walks from; null, the head. */
  readonly start: readonly Repo.Oid[] | null;
  /** The pull's commits read so far, in pages before this one. */
  readonly read: number;
  /** Of this page, oldest first, the commits a step before this one handled. */
  readonly done: number;
}

/**
 * The default branch moved from `old` to `new` (RefsOps.applyRefs, in its transaction): arm a range
 * for `act`, which moved it. A branch created or deleted closes nothing.
 */
function armClosing(
  access: Repo.ContextAccess,
  act: Acts.Def,
  old: Repo.Oid,
  next: Repo.Oid,
  now: number,
): void {
  const { sql } = access.context;
  const { id, created } = IssuesSql.putClosing(sql, act, old, next);
  if (created)
    QueueSql.enqueue(
      sql,
      { type: "issues/closes", id } satisfies ClosesMessage,
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: now,
      },
    );
}

/** Whether `ref` names this repository: `#n`, or `owner/name#n` with this one's owner and name. */
function isLocal(
  ref: ClosingRef,
  context: Repo.Context,
  ownerLogin: string | null,
): boolean {
  if (ref.repo === null) return true;
  if (ownerLogin === null) return false;
  return (
    ref.repo.toLowerCase() ===
    (ownerLogin + "/" + context.entity.name).toLowerCase()
  );
}

/** Close `number` as whoever did `act`, if it's an open issue (not a pull request) here. */
function closeOne(
  access: Repo.ContextAccess,
  act: Acts.Def,
  number: number,
  commitOid: Repo.Oid,
  pull: number | null,
  now: number,
): boolean {
  const row = IssuesSql.selectRow(access.context.sql, number);
  if (row === undefined || row.isPull !== 0 || row.state !== "open")
    return false;
  // Read again (commits with equal times reach a later page too): reopened since, it stays open.
  if (IssuesSql.closedByCommit(access.context.sql, number, commitOid))
    return false;
  // Whoever moves the default branch or merges into it can write here: its owner or a collaborator.
  const by = Acts.actorOf(act);
  const acting: Issues.Acting | null =
    by === null
      ? null
      : recorded({
          actor: by,
          act,
          role: "write",
          relation:
            by.accountId === access.context.entity.ownerId
              ? "owner"
              : "collaborator",
        });
  IssuesOps.setState(
    access,
    acting,
    row,
    {
      state: "closed",
      stateReason: "completed",
      commitOid,
      ...(pull === null ? {} : { pull }),
    },
    now,
  );
  return true;
}

/**
 * `commit` mentioned `number`, an issue or pull request here: its timeline says so, once, and why it
 * stays open when the commit closes it by its words but the path rule held it (heldOpen). Nothing
 * for what the commit itself closed (that event names it), or for the pull request it merged.
 */
function reference(
  sql: Repo.Context["sql"],
  by: Repo.Actor | null,
  number: number,
  commitOid: Repo.Oid,
  now: number,
  heldOpen?: string,
): void {
  if (
    IssuesSql.selectRow(sql, number) === undefined ||
    IssuesSql.closedByCommit(sql, number, commitOid) ||
    IssuesSql.referencedByCommit(sql, number, commitOid)
  )
    return;
  IssuesSql.insertEvent(
    sql,
    number,
    by,
    heldOpen === undefined
      ? { event: "referenced", commitOid }
      : { event: "referenced", commitOid, heldOpen },
    now,
  );
}

/**
 * The path rule on "Closes #n" (project-items-gate.ts; platform-lead's call): an open issue that's
 * an item of a folder's Project closes only when its closer's paths cover every such folder, judged
 * as the closer stands now, within the credential they moved or merged the branch with (canStill).
 * A closer it refuses holds it open. Keyed `<commit>#<number>`, the reason the timeline gives. Local
 * reads, and canStill (2) for each closer of a step, only when a folder is in it.
 */
async function heldOpen(
  access: Repo.ContextAccess,
  closes: readonly {
    readonly oid: Repo.Oid;
    readonly act: Acts.Def;
    readonly numbers: readonly number[];
  }[],
): Promise<Map<string, string>> {
  const { sql } = access.context;
  const out = new Map<string, string>();
  const judged = new Map<Acts.Def, Promise<PathGate | string>>();
  const gateOf = (act: Acts.Def): Promise<PathGate | string> => {
    const had = judged.get(act);
    if (had !== undefined) return had;
    const gate = canStill(access, act, "contents:write").then(
      (answer) => answer.paths,
      (error: unknown) =>
        "its closer can't write here now (" +
        (error instanceof Error ? error.message : String(error)) +
        ")",
    );
    judged.set(act, gate);
    return gate;
  };
  for (const c of closes)
    for (const number of c.numbers) {
      const row = IssuesSql.selectRow(sql, number);
      if (row === undefined || row.isPull !== 0 || row.state !== "open")
        continue;
      const folders = ProjectItemsSql.foldersOf(sql, number);
      if (folders.length === 0) continue;
      const of =
        "it's an item of the Project of " +
        folders.map((f) => f + "/").join(", ") +
        ", and ";
      const gate = await gateOf(c.act);
      const answer =
        typeof gate === "string"
          ? { ok: false as const, reason: gate }
          : gate.check(
              folders.map((f) => f + "/"),
              true,
            );
      if (!answer.ok) out.set(c.oid + "#" + String(number), of + answer.reason);
    }
  return out;
}

/**
 * The issue files among one commit's references, closed as `act`: record/close jobs of at most
 * CLOSE_BATCH, each one commit (RecordWrites.closeFiles). Nobody to commit as (a move with no
 * account), and they stay open, logged.
 */
function closeFiles(
  access: Repo.ContextAccess,
  act: Acts.Def,
  numbers: readonly number[],
  commit: Repo.Oid,
  pull: number | null,
): void {
  if (numbers.length === 0) return;
  if (Acts.actorOf(act) === null) {
    console.error(
      "issues/closes: nobody to close issue files " +
        numbers.join(", ") +
        " as; left open",
    );
    return;
  }
  const { sql } = access.context;
  const id = ActsSql.put(sql, act);
  for (let i = 0; i < numbers.length; i += Record_.CLOSE_BATCH)
    QueueSql.enqueue(
      sql,
      {
        type: "record/close",
        numbers: numbers.slice(i, i + Record_.CLOSE_BATCH),
        pull,
        commit,
        act: id,
        tries: 0,
      } satisfies RecordActor.CloseMessage,
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/** A failed read: tried again later, backing off, or the range dropped once it has failed too long. */
function retry(
  access: Repo.ContextAccess,
  message: ClosesMessage,
  range: IssuesSql.ClosingRow,
  why: string,
  now: number,
): void {
  const { sql } = access.context;
  const failed = IssuesSql.failClosing(sql, range.id, now);
  if (now - failed.failingSince >= CLOSING_GIVE_UP_MS) {
    console.error(
      "issues/closes: dropping the range " +
        range.old +
        ".." +
        range.new +
        " after " +
        String(failed.attempts) +
        " failed reads: " +
        why,
    );
    IssuesSql.deleteClosing(sql, range.id);
    return;
  }
  QueueSql.enqueue(sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled:
      now +
      Math.min(
        CLOSING_RETRY_MS * 2 ** Math.min(failed.attempts - 1, 10),
        CLOSING_RETRY_MAX_MS,
      ),
  });
}

/**
 * Where the pages after this one walk from. A full page: every start it didn't read (walked or
 * waiting) and the parents of what it read. A short page walked its starts to the end, so only the
 * starts it wasn't given remain.
 */
function frontier(
  all: readonly string[],
  walked: number,
  commits: readonly CodeEngineCommit[],
): string[] {
  const read = new Set(commits.map((c) => c.oid));
  const next = new Set<string>();
  const from =
    commits.length < CLOSING_PAGE
      ? all.slice(walked)
      : [...all, ...commits.flatMap((c) => c.parents)];
  for (const oid of from) if (!read.has(oid)) next.add(oid);
  return [...next];
}

/**
 * issues/closes: one page of a range. Never lets a throw out: a failed read is counted and tried
 * again later (retry).
 */
async function closesStep(
  access: Repo.ContextAccess,
  message: ClosesMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const range = IssuesSql.selectClosing(sql, message.id);
  if (range === undefined) return;
  // Before the read: a push from here on makes a range of its own.
  if (range.started === 0) IssuesSql.startClosing(sql, range.id);
  const all =
    range.start === null ? [range.new] : (JSON.parse(range.start) as string[]);
  const start = all.slice(0, CLOSING_STARTS);
  let commits: CodeEngineCommit[];
  try {
    const answer = await context.ports.engine.code<CodeEngineCommit[]>(
      await codeGrant(context, null),
      "log",
      { start, hide: [range.old], limit: CLOSING_PAGE },
    );
    if (!answer.ok) {
      if (answer.status === 400 || answer.status === 404) {
        console.error(
          "issues/closes: the engine can't read the range " +
            range.old +
            ".." +
            range.new +
            ": " +
            answer.message,
        );
        IssuesSql.deleteClosing(sql, range.id);
        return;
      }
      retry(access, message, range, answer.message, now);
      return;
    }
    commits = answer.value;
  } catch (error) {
    retry(
      access,
      message,
      range,
      error instanceof Error ? error.message : String(error),
      now,
    );
    return;
  }
  const merged = new Map(
    PullsSql.selectMergedBy(
      sql,
      commits.map((c) => c.oid),
    ).map((p) => [p.mergedOid, p]),
  );
  const pushes = ProvenanceSql.selectCommitPushes(
    sql,
    commits.map((c) => c.oid),
  );
  // Oldest first, as the commits landed; the ones a step before this handled skipped.
  const named = [...commits]
    .reverse()
    .slice(range.done)
    .map((c) => {
      // An issue or a comment githost wrote, between two pushes this range joined: not the pusher's words.
      if (pushes.get(c.oid)?.as === "issue")
        return { commit: c, pull: undefined, refs: [], mentions: [] };
      const pull = merged.get(c.oid);
      return {
        commit: c,
        pull,
        refs: [
          ...closingReferences(c.message),
          ...(pull === undefined ? [] : closingReferences(pull.body)),
        ],
        // What the message names at all: those it doesn't close say it mentioned them.
        mentions: [
          ...IssuesRefs.ownRefsOf(c.message).map(({ number }) => ({
            repo: null,
            number,
          })),
          ...IssuesRefs.crossRefsOf(c.message).map((r) => ({
            repo: r.owner + "/" + r.name,
            number: r.number,
          })),
        ],
      };
    });
  // As many commits as fit a step; the rest are the next step's.
  let fit = 0;
  let refs = 0;
  for (const n of named) {
    const closing = new Set(n.refs.map((r) => r.number));
    const taken =
      n.refs.length + n.mentions.filter((r) => !closing.has(r.number)).length;
    if (fit > 0 && refs + taken > CLOSES_PER_STEP) break;
    refs += taken;
    fit += 1;
  }
  const handled = named.slice(0, fit);
  // This repository's owner's login, only when a reference is qualified: one directory read.
  let ownerLogin: string | null = null;
  if (
    handled.some((n) => [...n.refs, ...n.mentions].some((r) => r.repo !== null))
  ) {
    try {
      ownerLogin =
        (await context.ports.directory.codeOwners(context.entity.ownerId, []))
          .owner?.login ?? null;
    } catch (error) {
      // Unknown: the page is tried again later rather than its qualified references lost.
      retry(
        access,
        message,
        range,
        error instanceof Error ? error.message : String(error),
        now,
      );
      return;
    }
  }
  const moved = ActsSql.select(sql, range.act);
  // The numbers issue files hold: closed by a commit as the closer, which the record aspect makes.
  const files = IssuesSql.selectFileNumbers(
    sql,
    handled.flatMap((n) => n.refs.map((r) => r.number)),
  );
  const closerOf = ({ pull, commit }: (typeof handled)[number]): Acts.Def => {
    if (pull === undefined || pull.mergedById === moved.accountId) return moved;
    // Merged into another branch, which this push brought: the merge's own act, where githost made it.
    const merge = pushes.get(commit.oid)?.act;
    return merge !== undefined && merge.accountId === pull.mergedById
      ? merge
      : {
          ...Acts.nobody,
          accountId: pull.mergedById,
          ownerId: pull.mergedByOwnerId,
        };
  };
  const held = await heldOpen(
    access,
    handled.map((n) => ({
      oid: n.commit.oid,
      act: closerOf(n),
      numbers: n.refs
        .filter((ref) => isLocal(ref, context, ownerLogin))
        .map((ref) => ref.number)
        .filter((x) => !files.has(x)),
    })),
  );
  context.storage.transactionSync(() => {
    for (const n of handled) {
      const act = closerOf(n);
      const by = Acts.actorOf(act);
      const local = n.refs.filter((ref) => isLocal(ref, context, ownerLogin));
      for (const ref of local) {
        const why = held.get(n.commit.oid + "#" + String(ref.number));
        if (why !== undefined)
          reference(sql, by, ref.number, n.commit.oid, now, why);
        else if (!files.has(ref.number))
          closeOne(
            access,
            act,
            ref.number,
            n.commit.oid,
            n.pull?.number ?? null,
            now,
          );
      }
      for (const ref of n.mentions)
        if (isLocal(ref, context, ownerLogin) && ref.number !== n.pull?.number)
          reference(sql, by, ref.number, n.commit.oid, now);
      closeFiles(
        access,
        act,
        [...new Set(local.map((r) => r.number))].filter((x) => files.has(x)),
        n.commit.oid,
        n.pull?.number ?? null,
      );
      // A squash merge: the pull's own commits never reach the branch, so their words are read apart.
      const onto = n.commit.parents[0];
      if (n.pull?.mergeMethod === "squash" && by !== null && onto !== undefined)
        QueueSql.enqueue(
          sql,
          {
            type: "issues/pull-closes",
            number: n.pull.number,
            oid: n.commit.oid,
            onto,
            head: n.pull.headOid,
            act: ActsSql.put(sql, act),
            start: null,
            read: 0,
            done: 0,
          } satisfies PullClosesMessage,
          { priority: Queue.PRIORITY_BACKGROUND },
        );
    }
    if (fit < named.length) {
      IssuesSql.partClosing(sql, range.id, range.done + fit);
      QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
      return;
    }
    const next = frontier(all, start.length, commits);
    if (next.length === 0) {
      IssuesSql.deleteClosing(sql, range.id);
      return;
    }
    if (next.length > CLOSING_FRONTIER)
      console.error(
        "issues/closes: the range " +
          range.old +
          ".." +
          range.new +
          " keeps more than " +
          String(CLOSING_FRONTIER) +
          " commits to walk from; reading the first of them",
      );
    IssuesSql.pageClosing(
      sql,
      range.id,
      JSON.stringify(next.slice(0, CLOSING_FRONTIER)),
    );
    QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
  });
}

/**
 * issues/pull-closes: one page of a squash-merged pull's own commits (`head ^onto`, CLOSING_PAGE, the
 * pull's packs and a fork head's lent ones), PULL_COMMITS_MAX in all. What their messages close is
 * closed as the pull's description's is: by the merger, with the squash commit and the pull, and the
 * path rule judging them as that merge. No other mention is said: the
 * commits never reached the branch. Subrequests: a fork head's loan 1, the engine 1, the directory 1
 * for an `owner/name#n`, canStill 2 for a folder's Project. A failed read throws: the queue retries it.
 */
async function pullClosesStep(
  access: Repo.ContextAccess,
  message: PullClosesMessage,
  now: number,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const all = message.start ?? [message.head];
  const start = all.slice(0, CLOSING_STARTS);
  const answer = await context.ports.engine.code<CodeEngineCommit[]>(
    await codeGrant(context, null, "code", message.number),
    "log",
    {
      start,
      hide: [message.onto],
      limit: Math.min(CLOSING_PAGE, PULL_COMMITS_MAX - message.read),
    },
  );
  if (!answer.ok) {
    if (answer.status === 400 || answer.status === 404) {
      console.error(
        "issues/pull-closes: the engine can't read pull " +
          String(message.number) +
          "'s commits: " +
          answer.message,
      );
      return;
    }
    throw new Error(answer.message);
  }
  const commits = answer.value;
  const named = [...commits]
    .reverse()
    .slice(message.done)
    .map((c) => ({ commit: c, refs: closingReferences(c.message) }));
  let fit = 0;
  let refs = 0;
  for (const n of named) {
    if (fit > 0 && refs + n.refs.length > CLOSES_PER_STEP) break;
    refs += n.refs.length;
    fit += 1;
  }
  const handled = named.slice(0, fit);
  const wanted = handled.flatMap((n) => n.refs);
  const ownerLogin = wanted.some((r) => r.repo !== null)
    ? ((await context.ports.directory.codeOwners(context.entity.ownerId, []))
        .owner?.login ?? null)
    : null;
  const numbers = [
    ...new Set(
      wanted
        .filter((ref) => isLocal(ref, context, ownerLogin))
        .map((ref) => ref.number),
    ),
  ];
  const files = IssuesSql.selectFileNumbers(sql, numbers);
  const act = ActsSql.select(sql, message.act);
  const held = await heldOpen(access, [
    {
      oid: message.oid,
      act,
      numbers: numbers.filter((x) => !files.has(x)),
    },
  ]);
  context.storage.transactionSync(() => {
    for (const number of numbers) {
      if (files.has(number)) continue;
      const why = held.get(message.oid + "#" + String(number));
      if (why !== undefined)
        reference(sql, Acts.actorOf(act), number, message.oid, now, why);
      else closeOne(access, act, number, message.oid, message.number, now);
    }
    closeFiles(
      access,
      act,
      numbers.filter((x) => files.has(x)),
      message.oid,
      message.number,
    );
    if (fit < named.length) {
      QueueSql.enqueue(
        sql,
        { ...message, done: message.done + fit } satisfies PullClosesMessage,
        { priority: Queue.PRIORITY_BACKGROUND },
      );
      return;
    }
    const read = message.read + commits.length;
    const next = frontier(all, start.length, commits);
    if (next.length === 0) return;
    if (read >= PULL_COMMITS_MAX) {
      console.error(
        "issues/pull-closes: pull " +
          String(message.number) +
          " has more than " +
          String(PULL_COMMITS_MAX) +
          " commits of its own; the rest aren't read for closing keywords",
      );
      return;
    }
    QueueSql.enqueue(
      sql,
      {
        ...message,
        start: next.slice(0, CLOSING_FRONTIER),
        read,
        done: 0,
      } satisfies PullClosesMessage,
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  });
}

export type { ClosesMessage, ClosingRef, PullClosesMessage };
export {
  CLOSING_PAGE,
  CLOSES_PER_STEP,
  CLOSING_REFS,
  CLOSING_RETRY_MAX_MS,
  CLOSING_GIVE_UP_MS,
  armClosing,
  pullClosesStep,
  PULL_COMMITS_MAX,
  closesStep,
  closingReferences,
};
