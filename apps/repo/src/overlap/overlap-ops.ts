// The overlap aspect's ops (program notebooks/overlap.md, witnessed.md; the gateway's
// overlap/store.ts): two agents changing one file learn of each other at push, before either opens
// a pull request.
//
// - The index holds active work only: branches here other than the default (the merge queue's
//   groups aside) and refs/pull/<n>/head. A ref update (RefsOps.apply, inside its transaction)
//   writes one pending row and arms overlap/fold: O(1), whatever it is. A deleted branch, a closed
//   pull request and a stale branch are forgotten by the fold, a page at a time; a branch's push is
//   measured by it, merge base..tip against the default branch (one engine read), so its rows are
//   what it changes: never what the default branch changed since it started or since it merged the
//   default branch in, and never a dropped commit's.
// - overlap/fold folds ≤ STEP_ROWS pushes: a measured one's paths replace the ref's rows; a pull
//   ref's push, or a measure the engine can't answer, joins them (≤ REF_PATHS), the ones set back to
//   the default branch leaving; and each other ref that now shares paths it didn't when
//   last told is told of, once: the agents on both sides get a notice on the outbox (people see it
//   on the pull request page). Two refs that are one line of work (one is the other's pull
//   request's base) are never an overlap.
// - Once a pull request exists, its head's paths are what it changes against its base: merge/compute
//   asks the engine for them in the call it makes anyway (+0), and `measured` replaces the rows. A
//   push of the measured commit folded later adds nothing the measure left out.
// - A pull request closed or merged forgets its head's rows (IssuesOps.setState), its branch's only
//   when no other open pull request has that head; a branch with no push for STALE_MS is swept.
import * as Acts from "../acts/acts.ts";
import * as ActorRef from "../inbox/actor-ref.ts";
import type { CodeActions } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import * as RecordEvent from "../events/record.ts";
import type * as Inbox from "../inbox/inbox.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Notify from "../notify/notify.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { isEnded, ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as Overlap from "./overlap.ts";
import * as OverlapSql from "./overlap-sql.ts";

const HEADS = "refs/heads/";
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";
const PULL_REF = /^refs\/pull\/(\d+)\/head$/;
/** Pushes one fold step takes. */
const STEP_ROWS = 4;
/** Rows a fold reads to find the other refs on its paths. */
const LOOKUP_ROWS = 200;
/** Shared paths read per other ref. */
const SHARED_ROWS = 200;
/** Other refs checked for one line of work per question; past it, a ref counts as separate work. */
const LINE_REFS = 50;
/** Refs one sweep step queues to forget. */
const STALE_REFS = 20;
/** Told overlaps one forget step removes per side. */
const FORGET_PAGE = 200;
/** Refs one remeasure step reads, in one engine call (the engine's MEASURE_PAIRS). */
const REMEASURE_REFS = 25;
/** Engine reads a measure may fail before it folds as a push. */
const MAX_ATTEMPTS = 5;
/** The pause before a failed engine read is tried again. */
const ENGINE_RETRY_MS = 30_000;
/** Notices one push sends at most: one to the pusher and one to the other side, per other ref. */
const NOTICES = 2 * Overlap.NOTICE_REFS;

type Context = Repo.Context;

const pullOfRef = (ref: string): number | undefined => {
  const m = PULL_REF.exec(ref);
  return m === null ? undefined : Number(m[1]);
};

/** A ref as a person types it: a branch's name, else the whole ref. */
const shortRef = (ref: string): string =>
  ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref;

/** A ref as the API names it: a full ref, or a branch's name. */
function fullRef(r: string): string {
  return r.startsWith("refs/") ? r : HEADS + r;
}

/** Active work the index takes: a branch here other than the default and the queue's, or a pull's head ref. */
function indexed(context: Context, ref: string): boolean {
  if (PULL_REF.test(ref)) return true;
  // A stopped agent's saved work (ended/<login>/<time>) is a copy kept, not work going on: it's
  // neither told nor told of. Its stop already says where it was kept (product-head, 2026-12-16).
  return (
    ref.startsWith(HEADS) &&
    ref !== HEADS + context.entity.defaultBranch &&
    !ref.startsWith(QUEUE_REFS) &&
    !isEnded(ref)
  );
}

/** A pull request's own ref: its branch when its head is here, else refs/pull/<n>/head. */
function ownRefOf(context: Context, row: PullsSql.PullRow): string {
  return row.headRepoId === context.entity.repoId && row.topic === null
    ? HEADS + row.headRef
    : "refs/pull/" + String(row.number) + "/head";
}

const isOpen = (context: Context, number: number): boolean =>
  IssuesSql.selectRow(context.sql, number)?.state === "open";

/** A ref's open pull request here: refs/pull/<n>/head's own, or the newest from the branch. One indexed read. */
function prOf(context: Context, ref: string): number | null {
  const n = pullOfRef(ref);
  if (n !== undefined) return n;
  if (!ref.startsWith(HEADS)) return null;
  const open = PullsSql.selectOpenPullsWithHead(
    context.sql,
    context.entity.repoId,
    ref.slice(HEADS.length),
    10,
  );
  return open.at(-1) ?? null;
}

/** Whether `ref`, last pushed at `pushedAt`, is open work at `now` (Overlap.OPEN_MS); saved work (ended/) never is. ≤ 1 indexed read. */
function openWork(
  context: Context,
  ref: string,
  pushedAt: number,
  now: number,
): boolean {
  // Saved work indexed before it was left out (indexed): never open, however recent.
  if (isEnded(ref)) return false;
  if (pushedAt >= now - Overlap.OPEN_MS) return true;
  // A pull's own ref counts while its pull request is open (prOf names any refs/pull/<n>/head's).
  const n = pullOfRef(ref);
  return n !== undefined ? isOpen(context, n) : prOf(context, ref) !== null;
}

/** The base refs of `ref`'s open pull requests here. At most two indexed reads. */
function basesOf(context: Context, ref: string): string[] {
  const n = pullOfRef(ref);
  const numbers =
    n !== undefined
      ? isOpen(context, n)
        ? [n]
        : []
      : ref.startsWith(HEADS)
        ? PullsSql.selectOpenPullsWithHead(
            context.sql,
            context.entity.repoId,
            ref.slice(HEADS.length),
            10,
          )
        : [];
  return numbers.flatMap((k) => {
    const row = PullsSql.selectRow(context.sql, k);
    return row === undefined ? [] : [HEADS + row.baseRef];
  });
}

/**
 * Whether another ref is one line of work with `ref` rather than separate work: one is the base of
 * the other's open pull request, so their shared paths are the work building on itself. Cached per
 * question; at most LINE_REFS other refs are looked up.
 */
function lineOf(context: Context, ref: string): (other: string) => boolean {
  const mine = new Set(basesOf(context, ref));
  const seen = new Map<string, boolean>();
  return (other) => {
    if (mine.has(other)) return true;
    let v = seen.get(other);
    if (v === undefined) {
      v = seen.size < LINE_REFS && basesOf(context, other).includes(ref);
      seen.set(other, v);
    }
    return v;
  };
}

/** Still active work: the branch exists and isn't the default, or the pull request is open. */
function live(context: Context, ref: string): boolean {
  // The default branch moved here (a rename, a change of default) is no longer work in progress.
  if (ref === HEADS + context.entity.defaultBranch) return false;
  const n = pullOfRef(ref);
  if (n !== undefined) return isOpen(context, n);
  return RefsSql.select(context.sql, ref) !== undefined;
}

function enqueue(
  context: Context,
  type: "overlap/fold" | "overlap/sweep" | "overlap/remeasure",
  at?: number,
): void {
  QueueSql.enqueue(
    context.sql,
    { type },
    at === undefined
      ? { priority: Queue.PRIORITY_BACKGROUND }
      : { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** A row for the fold, and the fold armed. O(1). */
function queueFold(
  context: Context,
  row: Omit<OverlapSql.PendingInsert, "reverted"> & {
    readonly reverted?: readonly string[];
  },
): void {
  OverlapSql.insertPending(context.sql, { reverted: [], ...row });
  if (OverlapSql.armFold(context.sql)) enqueue(context, "overlap/fold");
}

/** `ref` forgotten by the fold, a page at a time. O(1) here. */
function queueForget(context: Context, ref: string, at: number): void {
  queueFold(context, {
    kind: "forget",
    ref,
    oid: ZERO_OID,
    paths: null,
    actor: null,
    at,
  });
}

/**
 * A ref moved (RefsOps.apply, inside its transaction): one pending row, O(1). A deleted ref is
 * forgotten; a branch's push is measured; a pull ref's paths join.
 */
function refMoved(
  access: Repo.ContextAccess,
  write: Refs.Write,
  command: Refs.Command,
  now: number,
): void {
  const { context } = access;
  if (command.name === HEADS + context.entity.defaultBranch) {
    watchedMoved(context, write, command, now);
    // What the default branch took in is no one's work any more: the index is measured again.
    if (command.new !== ZERO_OID) queueRemeasure(context);
    return;
  }
  if (!indexed(context, command.name)) return;
  if (command.new === ZERO_OID) {
    queueForget(context, command.name, now);
    return;
  }
  const changed = command.changed ?? null;
  const reverted = new Set(changed?.reverted ?? []);
  // A branch's push is measured: merge base..tip against the default branch, as its pull request
  // would be. The engine's paths compare the tip with the old tip and the default branch's tip as
  // the push found it, so a branch started from an older commit, or one that merged the default
  // branch while it kept moving, would hold what the default branch changed. A pull's own ref is
  // measured by its merge/compute; its push joins.
  const measure = command.name.startsWith(HEADS);
  queueFold(context, {
    kind: measure ? "measure" : "push",
    ref: command.name,
    oid: command.new,
    paths:
      changed === null
        ? null
        : changed.paths
            .filter((p) => !reverted.has(p))
            .slice(0, Overlap.REF_PATHS),
    reverted: [...reverted],
    actor: Acts.actorOf(write.act),
    at: now,
  });
}

/**
 * The default branch moved: if it changed a file every agent works by (Overlap.WATCHED), one
 * pending row tells each agent with open work here, a page per step. O(1). A merge's write doesn't
 * say what it changed: pullMerged tells of those.
 */
function watchedMoved(
  context: Context,
  write: Refs.Write,
  command: Refs.Command,
  now: number,
): void {
  const changed = command.changed ?? null;
  if (command.new === ZERO_OID || changed === null) return;
  const reverted = new Set(changed.reverted);
  const watched = changed.paths.filter(
    (p) => Overlap.WATCHED.includes(p) && !reverted.has(p),
  );
  queueWatched(
    context,
    command.name,
    command.new,
    watched,
    Acts.actorOf(write.act),
    now,
  );
}

/** The default branch `ref` is at `oid` by `actor`, `watched` changed: its row for the fold, if any. */
function queueWatched(
  context: Context,
  ref: string,
  oid: Repo.Oid,
  watched: readonly string[],
  actor: Repo.Actor | null,
  now: number,
): void {
  if (watched.length === 0) return;
  queueFold(context, {
    kind: "watched",
    ref,
    oid,
    paths: watched,
    actor,
    at: now,
  });
}

/**
 * Pull request `row` merged (PullsOps.recordMerged, in its transaction, directly or by the queue):
 * into the default branch, the watched files among its head's indexed paths changed there, and the
 * agents are told as for a push. The index keeps a head's rows until the fold forgets them
 * (pullClosed), after this. Four seeks.
 */
function pullMerged(
  access: Repo.ContextAccess,
  row: PullsSql.PullRow,
  merged: {
    readonly by: Repo.Actor;
    readonly oid: Repo.Oid;
    readonly at: number;
  },
): void {
  const { context } = access;
  const base = fullRef(row.baseRef);
  if (base !== HEADS + context.entity.defaultBranch) return;
  const watched = OverlapSql.selectKnown(
    context.sql,
    ownRefOf(context, row),
    Overlap.WATCHED,
  );
  queueWatched(context, base, merged.oid, [...watched], merged.by, merged.at);
}

/**
 * One page of a watched row: the next WATCH_PAGE agents with open work, each told once (reason
 * "subscribed"), never the pusher. Returns whether the row is done. ≤ WATCH_PAGE seeks and puts.
 */
function watchedPage(
  context: Context,
  row: OverlapSql.PendingRow,
  now: number,
): boolean {
  const { sql, entity } = context;
  const agents = OverlapSql.selectAgentsAfter(
    sql,
    row.cursor,
    Overlap.WATCH_PAGE,
  );
  const paths = OverlapSql.strings(row.paths);
  const box = ReplicationOps.inboxOutbox(context, entity, now);
  const actor: Inbox.ActorRef | null =
    row.actor === null ? null : ActorRef.actorRef(row.actor, row.actorOwner);
  for (const agentId of agents) {
    if (agentId === row.actor) continue;
    const delivery: Inbox.Delivery = {
      event: "r" + String(entity.repoId) + ".a" + String(row.seq),
      repo: {
        repoId: entity.repoId,
        tenantId: entity.tenantId,
        visibility: entity.visibility,
      },
      subject: {
        type: "Commit",
        title:
          paths.join(", ") +
          " changed on " +
          shortRef(row.ref) +
          " (" +
          row.oid.slice(0, 7) +
          ")",
        url: "/repos/" + String(entity.repoId) + "/commits/" + row.oid,
      },
      reason: "subscribed",
      involved: null,
      actor,
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      admin: false,
      at: row.at,
    };
    box.put(Notify.inboxDest(agentId), {
      type: "inbox/delivery",
      at: row.at,
      delivery,
    });
  }
  const last = agents.at(-1);
  if (agents.length < Overlap.WATCH_PAGE || last === undefined) {
    OverlapSql.deletePending(sql, row.seq);
    return true;
  }
  OverlapSql.setPendingCursor(sql, row.seq, last);
  return false;
}

/** One push into the index: fresh, its set-back paths gone, its paths in (≤ REF_PATHS); what it holds of them. */
function fold(
  context: Context,
  row: OverlapSql.PendingRow,
  paths: readonly string[] | null,
): string[] {
  const { sql } = context;
  // A measure answered: the branch is exactly what it changes against the default branch now.
  if (row.kind === "replace" && paths !== null) {
    const held = paths.slice(0, Overlap.REF_PATHS);
    OverlapSql.replaceRef(
      sql,
      row.ref,
      held,
      { agentId: row.actor, ownerId: row.actorOwner },
      row.at,
    );
    OverlapSql.touchRef(sql, row.ref, row.at);
    return held.toSorted();
  }
  OverlapSql.touchRef(sql, row.ref, row.at);
  const reverted = OverlapSql.strings(row.reverted);
  if (reverted.length > 0) OverlapSql.deletePaths(sql, row.ref, reverted);
  if (paths === null || paths.length === 0) return [];
  const known = OverlapSql.selectKnown(sql, row.ref, paths);
  const room = Math.max(
    0,
    Overlap.REF_PATHS - OverlapSql.countRef(sql, row.ref),
  );
  const added = paths.filter((p) => !known.has(p)).slice(0, room);
  const held = [...known, ...added];
  OverlapSql.upsertPaths(
    sql,
    row.ref,
    held,
    { agentId: row.actor, ownerId: row.actorOwner },
    row.at,
  );
  return held.toSorted();
}

/** "pull request #12", "fix/geo (pull request #11)", or a branch alone. */
function whereOf(ref: string, pr: number | null): string {
  const n = pullOfRef(ref);
  if (n !== undefined) return "pull request #" + String(n);
  return (
    shortRef(ref) + (pr === null ? "" : " (pull request #" + String(pr) + ")")
  );
}

/** How long ago `at` was, as a line says it: "just now", "5 min ago", "3 h ago", "2 days ago". */
function agoOf(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return String(min) + " min ago";
  const h = Math.floor(min / 60);
  if (h < 48) return String(h) + " h ago";
  return String(Math.floor(h / 24)) + " days ago";
}

/**
 * Who last pushed `other`'s work on these paths and how long ago, for a push's line: ", by
 * owner/agent, pushed 5 min ago". An owned agent's login names its owner. The login is the one its
 * push kept (one indexed read); a push that kept none says only when.
 */
function whoAndWhen(
  context: Context,
  other: string,
  rows: readonly OverlapSql.PathRow[],
  now: number,
): { readonly who: string; readonly when: string } {
  const last = rows.reduce((a, b) => (b.pushedAt > a.pushedAt ? b : a));
  const login =
    last.agentId === null
      ? null
      : RefsSql.selectPusherLogin(context.sql, other, last.agentId);
  return {
    who: login === null ? "" : ", by " + login,
    when: ", pushed " + agoOf(last.pushedAt, now),
  };
}

/**
 * A line within LINE_CHARS that never cuts a name: who and when whole when they fit, else who
 * alone, else neither (the line itself cut, as before).
 */
function fitted(
  line: string,
  tail: { readonly who: string; readonly when: string },
): string {
  for (const t of [tail.who + tail.when, tail.who])
    if (line.length + t.length <= LINE_CHARS) return line + t;
  return cut(line);
}

/** Where a notice points: the API's overlaps for the told side's own ref (its thread, too). */
const overlapsUrl = (repoId: number, ref: string): string =>
  "/repos/" +
  String(repoId) +
  "/overlaps?ref=" +
  encodeURIComponent(shortRef(ref)).replace(/%2F/g, "/");

/**
 * Tell of each other ref (≤ NOTICE_REFS) that now shares paths with `ref` it didn't when last
 * told: one notice to each agent on either side, never a person (they see the pull request page),
 * never when one agent is on both sides. Local SQL and outbox puts.
 */
function announce(
  context: Context,
  row: OverlapSql.PendingRow,
  paths: readonly string[],
  now: number,
): void {
  const { sql, entity } = context;
  const sameLine = lineOf(context, row.ref);
  // Each other ref's last push (its rows share it: touchRef).
  const pushed = new Map<string, number>();
  for (const r of OverlapSql.selectOthersOn(sql, row.ref, paths, LOOKUP_ROWS))
    pushed.set(r.ref, Math.max(pushed.get(r.ref) ?? 0, r.pushedAt));
  const others = [...pushed]
    .filter(([o, at]) => !sameLine(o) && openWork(context, o, at, now))
    .map(([o]) => o)
    .slice(0, Overlap.NOTICE_REFS);
  if (others.length === 0) return;
  const box = ReplicationOps.inboxOutbox(context, entity, now);
  const repo: Inbox.RepoRef = {
    repoId: entity.repoId,
    tenantId: entity.tenantId,
    visibility: entity.visibility,
  };
  const pr = prOf(context, row.ref);
  const actorRef = (
    agentId: number | null,
    ownerId: number | null,
  ): Inbox.ActorRef | null =>
    agentId === null ? null : ActorRef.actorRef(agentId, ownerId);
  const tell = (
    accountId: number,
    title: string,
    url: string,
    actor: Inbox.ActorRef | null,
    event: string,
  ): void => {
    const delivery: Inbox.Delivery = {
      event,
      repo,
      subject: { type: "Commit", title, url },
      reason: "subscribed",
      involved: null,
      actor,
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      admin: false,
      at: row.at,
    };
    box.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at: row.at,
      delivery,
    });
  };
  let told = 0;
  for (const [i, other] of others.entries()) {
    if (told >= NOTICES) break;
    const shared = OverlapSql.selectShared(sql, row.ref, other, SHARED_ROWS);
    const first = shared[0];
    if (first === undefined) continue;
    // One agent's (or person's) own branches overlapping: nobody else to tell.
    if (shared.every((s) => s.agentId === row.actor)) continue;
    const [a, b] = row.ref < other ? [row.ref, other] : [other, row.ref];
    const before = OverlapSql.selectSeen(sql, a, b);
    if (shared.every((s) => before.has(s.path))) continue;
    OverlapSql.putSeen(
      sql,
      a,
      b,
      shared.map((s) => s.path),
      now,
    );
    // One fact, one feed row: the push's ref and the other's, what they share, who's on each side.
    RecordEvent.event(
      context,
      {
        type: "overlap.found",
        actor:
          row.actor === null
            ? null
            : { accountId: row.actor, ownerId: row.actorOwner },
        subject: { kind: "ref", id: row.ref },
        payload: {
          ref: row.ref,
          otherRef: other,
          paths: shared.slice(0, Overlap.NOTICE_PATHS).map((s) => s.path),
          pathsTotal: shared.length,
          pull: pr,
          otherPull: prOf(context, other),
          other: { agentId: first.agentId, ownerId: first.ownerId },
        },
      },
      now,
      { act: Acts.NOBODY },
    );
    const lead =
      first.path +
      (shared.length > 1 ? " and " + String(shared.length - 1) + " more" : "");
    const event =
      "r" + String(entity.repoId) + ".o" + String(row.seq) + "." + String(i);
    // The pusher, if an agent, hears of the other ref, in its own ref's thread.
    if (row.actor !== null && row.actorOwner !== null) {
      told += 1;
      tell(
        row.actor,
        lead + " also changed on " + whereOf(other, prOf(context, other)),
        overlapsUrl(entity.repoId, row.ref),
        actorRef(first.agentId, first.ownerId),
        event,
      );
    }
    // The other ref's agents hear of the push, in theirs.
    const agents = new Set(
      shared
        .filter(
          (s) =>
            s.ownerId !== null && s.agentId !== null && s.agentId !== row.actor,
        )
        .map((s) => s.agentId),
    );
    for (const agentId of agents)
      if (agentId !== null && told < NOTICES) {
        told += 1;
        tell(
          agentId,
          lead + " also changed on " + whereOf(row.ref, pr),
          overlapsUrl(entity.repoId, other),
          actorRef(row.actor, row.actorOwner),
          event,
        );
      }
  }
}

/** The engine's answer for a measure: what each tip holds against its base (overlap-paths). */
type HeldAnswer = CodeActions["overlap-paths"]["answer"];
type Held = HeldAnswer["answers"][number];

/**
 * A branch push's measure (one engine read, none when its pull request measured that commit): the
 * branch's paths against its open pull request's base, else the default branch, now (merge
 * base..tip). In
 * its own transaction after: answered, the row replaces the ref's rows; refused, or failed
 * MAX_ATTEMPTS times, it folds as the push it was; failed, the step waits ENGINE_RETRY_MS.
 * Returns whether the step must wait.
 */
async function measure(
  context: Context,
  row: OverlapSql.PendingRow,
  now: number,
): Promise<boolean> {
  const { sql } = context;
  // Against its open pull request's base when it has one (a stacked branch holds none of its
  // parent's paths), as merge/compute measures it; else the default branch.
  const pull = prOf(context, row.ref);
  const base =
    (pull === null ? undefined : PullsSql.selectRow(sql, pull)?.baseRef) ??
    context.entity.defaultBranch;
  const ours = RefsSql.select(sql, HEADS + base)?.oid ?? null;
  let answer: { paths: readonly string[] } | "refused" | null = null;
  // Its pull request's pass already measured this commit against its base: fold as the push,
  // which keeps to those paths (foldRow), with no engine read.
  if (ours === null || OverlapSql.selectMeasured(sql, row.ref) === row.oid)
    answer = "refused";
  else
    try {
      const a = await context.ports.engine.code<HeldAnswer>(
        await codeGrant(context, null),
        "overlap-paths",
        {
          pairs: [{ ours, theirs: row.oid }],
          paths: Overlap.REF_PATHS,
        },
      );
      // A truncated list isn't the branch's whole change: fold the push's paths instead. Another
      // history (an orphan branch, an unrelated import) isn't work on the base at all: it holds
      // nothing, rather than every file it has. Null (out of time) is tried again.
      const held: Held | undefined = a.ok ? a.value.answers[0] : undefined;
      answer =
        held === undefined || (held !== null && "error" in held)
          ? "refused"
          : held === null
            ? null
            : held.unrelated === true
              ? { paths: [] }
              : held.truncated
                ? "refused"
                : { paths: held.paths };
    } catch (error) {
      console.error(
        "overlap/fold: the engine's paths failed:",
        error instanceof Error ? error.message : String(error),
      );
    }
  return context.storage.transactionSync(() => {
    if (answer === "refused") OverlapSql.setPendingPush(sql, row.seq);
    else if (answer !== null) {
      // The paths this push changed are its pusher's work now, as a fast-forward's are (upsertPaths):
      // a replace keeps a row's pusher, so without this a branch's first pusher (who set it up, say)
      // would be told of every overlap on it for good. Rows ahead of this one have folded.
      if (row.paths !== null)
        OverlapSql.setPushers(
          sql,
          row.ref,
          OverlapSql.strings(row.paths),
          { agentId: row.actor, ownerId: row.actorOwner },
          row.at,
        );
      OverlapSql.setPendingReplace(sql, row.seq, answer.paths);
    } else if (OverlapSql.countPendingAttempt(sql, row.seq) >= MAX_ATTEMPTS)
      OverlapSql.setPendingPush(sql, row.seq);
    else {
      enqueue(context, "overlap/fold", now + ENGINE_RETRY_MS);
      return true;
    }
    return false;
  });
}

/**
 * One pending row, in its own transaction: a forget's page, or a push folded with its notices.
 * Returns whether the row is done: a forget with pages left isn't, and nothing after it may fold
 * yet (its next page deletes the ref's rows, a later push's with them).
 */
function foldRow(
  context: Context,
  row: OverlapSql.PendingRow,
  now: number,
): boolean {
  const { sql } = context;
  return context.storage.transactionSync(() => {
    if (row.kind === "forget") {
      if (!OverlapSql.forgetPage(sql, row.ref, FORGET_PAGE)) return false;
      OverlapSql.deletePending(sql, row.seq);
      return true;
    }
    if (row.kind === "watched") return watchedPage(context, row, now);
    OverlapSql.deletePending(sql, row.seq);
    if (!live(context, row.ref)) return true;
    let paths = row.paths === null ? null : OverlapSql.strings(row.paths);
    // Its pull request's pass already measured this commit against its base: keep to those paths.
    if (
      row.kind === "push" &&
      paths !== null &&
      OverlapSql.selectMeasured(sql, row.ref) === row.oid
    ) {
      const kept = OverlapSql.selectKnown(sql, row.ref, paths);
      paths = paths.filter((p) => kept.has(p));
    }
    const held = fold(context, row, paths);
    if (held.length > 0) announce(context, row, held, now);
    return true;
  });
}

/**
 * overlap/fold: ≤ STEP_ROWS pending rows in seq order, each in its own transaction, with at most
 * one engine read (a measure, which waits after a failure). A forget with pages left
 * ends the step: rows after it wait for it, so its pages never delete what a later push wrote. A row that throws is dropped, logged,
 * so it can't hold up the rest. Then the next step queued while any wait, else the mark clears;
 * the stale sweep is armed by the index's oldest push. Returns whether more is left.
 */
async function foldStep(
  access: Repo.ContextAccess,
  now: number,
): Promise<boolean> {
  const { context } = access;
  const { sql } = context;
  let measuredOne = false;
  for (const row of OverlapSql.selectPending(sql, STEP_ROWS)) {
    let current = row;
    if (row.kind === "measure") {
      if (measuredOne) break;
      measuredOne = true;
      if (await measure(context, row, now)) return true;
      // Rows fold in order: if the measured row isn't next any more (another step took it
      // meanwhile), this step stops rather than fold what comes after it.
      const again = OverlapSql.selectPending(sql, 1)[0];
      if (again?.seq !== row.seq) break;
      current = again;
    }
    try {
      if (!foldRow(context, current, now)) break;
    } catch (error) {
      console.error(
        "overlap/fold: dropping " + current.kind + " of " + current.ref + ":",
        error instanceof Error ? error.message : String(error),
      );
      // A dropped forget leaves its told pairs (overlap_seen): if the branch's name is used again,
      // they keep an overlap it shares with an old pair from being told once. Accepted: a forget
      // is dropped only when its SQL throws.
      context.storage.transactionSync(() => {
        OverlapSql.deletePending(sql, current.seq);
      });
    }
  }
  return context.storage.transactionSync(() => {
    const oldest = OverlapSql.selectOldestPush(sql);
    if (oldest !== null && OverlapSql.armSweep(sql, oldest + Overlap.STALE_MS))
      enqueue(context, "overlap/sweep", oldest + Overlap.STALE_MS);
    const more = OverlapSql.anyPending(sql);
    if (more) enqueue(context, "overlap/fold");
    else OverlapSql.clearFold(sql);
    return more;
  });
}

/**
 * Pull request `number`'s paths as merge/compute measured them at `head` (merge base..head, ≤
 * REF_PATHS, sorted): they replace its own ref's rows, so the branch is measured against the base
 * its pull request states. Kept rows keep their pusher; new ones take the branch's last pusher (its
 * log), else its rows', else the pull's author (a fork's head). A truncated measure leaves the next push of `head` free to add. Only for an open pull request still at `head`. In the caller's transaction.
 */
function measured(
  access: Repo.ContextAccess,
  number: number,
  head: string,
  paths: readonly string[],
  truncated: boolean,
  now: number,
): void {
  const { context } = access;
  const row = PullsSql.selectRow(context.sql, number);
  const issue = IssuesSql.selectRow(context.sql, number);
  if (
    row === undefined ||
    issue === undefined ||
    issue.state !== "open" ||
    row.headOid !== head
  )
    return;
  const ref = ownRefOf(context, row);
  // New rows are the branch's pusher's, as its log says: the pull request's author may be someone
  // else (a lead opening it for its agent), who'd then hear of every overlap on work that isn't
  // theirs. A fork's head has no pusher here, so its pull's author stands in.
  const rows = OverlapSql.selectRefPusher(context.sql, ref);
  const mover = Acts.actorOf(RefsSql.lastMover(context.sql, ref));
  const like = {
    agentId: mover?.accountId ?? rows?.agentId ?? issue.authorId,
    ownerId:
      mover !== null
        ? mover.ownerId
        : rows !== undefined
          ? rows.ownerId
          : issue.authorOwnerId,
    pushedAt: rows?.pushedAt ?? now,
  };
  OverlapSql.replaceRef(
    context.sql,
    ref,
    paths.slice(0, Overlap.REF_PATHS),
    like,
    like.pushedAt,
  );
  // A truncated measure isn't the whole change: later pushes of `head` may still add to it.
  if (truncated) OverlapSql.forgetMeasured(context.sql, ref);
  else OverlapSql.setMeasured(context.sql, ref, head);
}

/**
 * Pull request `number` closed or merged (IssuesOps.setState, after its state is written): its
 * refs/pull head is forgotten, and its branch here unless another open pull request has that head
 * (it's still that one's work). Queued for the fold: O(1) here. In the caller's transaction.
 */
function pullClosed(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): void {
  const { context } = access;
  queueForget(context, "refs/pull/" + String(number) + "/head", now);
  const row = PullsSql.selectRow(context.sql, number);
  if (
    row === undefined ||
    row.headRepoId !== context.entity.repoId ||
    row.topic !== null
  )
    return;
  const others = PullsSql.selectOpenPullsWithHead(
    context.sql,
    context.entity.repoId,
    row.headRef,
    1,
  );
  if (others.length === 0) queueForget(context, HEADS + row.headRef, now);
}

/** The remeasure pass armed (the default branch moved), unless it's under way: its end looks again. O(1). */
function queueRemeasure(context: Context): void {
  if (OverlapSql.armRemeasure(context.sql)) enqueue(context, "overlap/remeasure");
}

/** A ref's tip, and its base's: its open pull request's base, else the default branch. Null when it isn't measurable work. */
function pairOf(
  context: Context,
  ref: string,
): { readonly ours: string; readonly theirs: string } | null {
  const { sql } = context;
  const n = pullOfRef(ref);
  const pull = n ?? prOf(context, ref);
  const row = pull === null ? undefined : PullsSql.selectRow(sql, pull);
  const theirs =
    n !== undefined ? (row?.headOid ?? null) : (RefsSql.select(sql, ref)?.oid ?? null);
  const base = row?.baseRef ?? context.entity.defaultBranch;
  const ours = RefsSql.select(sql, HEADS + base)?.oid ?? null;
  return theirs === null || ours === null ? null : { ours, theirs };
}

/**
 * overlap/remeasure (githost#95): the next ≤ REMEASURE_REFS indexed refs by name, each measured
 * again against its base in one engine read (overlap-paths), keep only the paths they still hold:
 * a branch whose work the default branch took in (merged, squashed, cherry-picked) leaves the index,
 * path by path. Never adds a path: a push does that. A ref that isn't indexed work (saved work under
 * ended/, rows from before it was left out), or no longer live, is forgotten. A ref with a push
 * waiting, or whose tip or base moved during the read, is left to its own measure. When the pass
 * reaches the end and the default branch moved since it began, it starts again. One engine read a
 * step, ≤ REMEASURE_REFS seeks and indexed reads per ref. Returns whether more is left.
 */
async function remeasureStep(
  access: Repo.ContextAccess,
  now: number,
): Promise<boolean> {
  const { context } = access;
  const { sql } = context;
  const main = HEADS + context.entity.defaultBranch;
  type Asked = { ref: string; ours: string; theirs: string };
  const plan = context.storage.transactionSync(() => {
    const at = OverlapSql.selectRemeasure(sql);
    const base = at.base ?? RefsSql.select(sql, main)?.oid ?? null;
    const refs = OverlapSql.selectRefsAfter(sql, at.after, REMEASURE_REFS);
    const asked: Asked[] = [];
    for (const ref of refs) {
      if (!indexed(context, ref) || !live(context, ref)) {
        OverlapSql.deleteRefRows(sql, ref);
        queueForget(context, ref, now);
        continue;
      }
      if (OverlapSql.anyPendingOf(sql, ref)) continue;
      const pair = pairOf(context, ref);
      if (pair !== null) asked.push({ ref, ...pair });
    }
    OverlapSql.setRemeasure(sql, base, at.after);
    return { base, refs, asked };
  });
  let answers: readonly Held[] = [];
  if (plan.asked.length > 0) {
    const a = await context.ports.engine.code<HeldAnswer>(
      await codeGrant(context, null),
      "overlap-paths",
      {
        pairs: plan.asked.map(({ ours, theirs }) => ({ ours, theirs })),
        paths: Overlap.REF_PATHS,
      },
    );
    if (!a.ok) throw new Error("overlap-paths answered " + String(a.status));
    answers = a.value.answers;
  }
  return context.storage.transactionSync(() => {
    // Where this step got to: past the last ref it read, or before the first the engine ran out of time for.
    let after = plan.refs.at(-1) ?? null;
    for (const [i, q] of plan.asked.entries()) {
      const held = answers[i] ?? null;
      if (held === null) {
        const k = plan.refs.indexOf(q.ref);
        after = k > 0 ? (plan.refs[k - 1] ?? null) : OverlapSql.selectRemeasure(sql).after;
        break;
      }
      if ("error" in held || held.truncated) continue;
      const current = pairOf(context, q.ref);
      if (
        current === null ||
        current.ours !== q.ours ||
        current.theirs !== q.theirs ||
        OverlapSql.anyPendingOf(sql, q.ref)
      )
        continue;
      OverlapSql.keepPaths(sql, q.ref, held.unrelated === true ? [] : held.paths);
    }
    const done = plan.refs.length < REMEASURE_REFS && after === (plan.refs.at(-1) ?? null);
    if (!done) {
      OverlapSql.setRemeasure(sql, plan.base, after ?? "");
      enqueue(context, "overlap/remeasure");
      return true;
    }
    const tip = RefsSql.select(sql, main)?.oid ?? null;
    if (tip !== null && tip !== plan.base) {
      OverlapSql.setRemeasure(sql, tip, "");
      enqueue(context, "overlap/remeasure");
      return true;
    }
    OverlapSql.clearRemeasure(sql);
    return false;
  });
}

/** overlap/sweep: ≤ STALE_REFS refs with no push for STALE_MS queued to forget; the next due time, or null. */
function sweep(access: Repo.ContextAccess, now: number): number | null {
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const cutoff = now - Overlap.STALE_MS;
    for (const ref of OverlapSql.selectStaleRefs(
      sql,
      cutoff,
      Overlap.REF_PATHS,
    ).slice(0, STALE_REFS)) {
      OverlapSql.deleteRefRows(sql, ref);
      queueForget(context, ref, now);
    }
    const oldest = OverlapSql.selectOldestPush(sql);
    const next =
      oldest === null
        ? null
        : oldest < cutoff
          ? now
          : oldest + Overlap.STALE_MS;
    OverlapSql.setSweepDue(sql, next);
    if (next !== null) enqueue(context, "overlap/sweep", next);
    return next;
  });
}

// --- the push's own lines ---

/** Lines a push's report carries at most, and characters each. */
const PUSH_LINES = 5;
const LINE_CHARS = 200;
/** Other refs one updated ref of a push examines, newest first: each costs a few indexed reads. */
const PUSH_REFS = 20;

const cut = (s: string): string =>
  s.length <= LINE_CHARS ? s : s.slice(0, LINE_CHARS - 1) + "…";

/**
 * What a push tells its pusher at once (git-receive's report, band 2): for its updated branches,
 * the other open work already changing the paths it changed, one line per other ref, then a link
 * to the newest of them as a person reads it (its pull request's files, else the branch compared
 * with the default), which git completes with the repository's own URL. Each line names who last
 * pushed there and how long ago (one indexed read of ref_log per line). Not the pusher's own other
 * branches, nor one line of work. ≤ PUSH_LINES lines of ≤ LINE_CHARS with the link; local SQL
 * only, ≤ LOOKUP_ROWS rows and the newest ≤ PUSH_REFS other refs per updated ref (≤ PUSH_LINES of them).
 */
function pushLines(
  context: Context,
  commands: readonly Refs.Command[],
  actor: Repo.Actor | null,
  now: number,
): {
  readonly lines: string[];
  readonly link: { readonly text: string; readonly path: string } | null;
} {
  const { sql, entity } = context;
  const lines: string[] = [];
  const others = new Set<string>();
  let newest: { ref: string; at: number } | null = null;
  for (const c of commands.slice(0, PUSH_LINES)) {
    if (c.new === ZERO_OID || !indexed(context, c.name)) continue;
    const changed = c.changed ?? null;
    if (changed === null) continue;
    const reverted = new Set(changed.reverted);
    const paths = changed.paths
      .filter((p) => !reverted.has(p))
      .slice(0, LOOKUP_ROWS);
    if (paths.length === 0) continue;
    const sameLine = lineOf(context, c.name);
    const byRef = new Map<string, OverlapSql.PathRow[]>();
    for (const r of OverlapSql.selectOthersOn(sql, c.name, paths, LOOKUP_ROWS))
      byRef.set(r.ref, [...(byRef.get(r.ref) ?? []), r]);
    // The newest PUSH_REFS other refs not already told: a push on hot paths reads a bounded few.
    const newestFirst = [...byRef]
      .filter(([other]) => !others.has(other))
      .map(([other, rows]) => ({
        other,
        rows,
        at: Math.max(...rows.map((r) => r.pushedAt)),
      }))
      .toSorted((a, b) =>
        a.at !== b.at ? b.at - a.at : a.other < b.other ? -1 : 1,
      )
      .slice(0, PUSH_REFS);
    for (const { other, rows, at } of newestFirst) {
      if (
        sameLine(other) ||
        !live(context, other) ||
        !openWork(context, other, at, now)
      )
        continue;
      if (actor !== null && rows.every((r) => r.agentId === actor.accountId))
        continue;
      others.add(other);
      if (newest === null || at > newest.at) newest = { ref: other, at };
      if (lines.length >= PUSH_LINES - 1) continue;
      const names = [...new Set(rows.map((r) => r.path))].toSorted();
      lines.push(
        fitted(
          "overlap: " +
            (names[0] ?? "") +
            (names.length > 1
              ? " and " + String(names.length - 1) + " more"
              : "") +
            " also changing on " +
            whereOf(other, prOf(context, other)),
          whoAndWhen(context, other, rows, now),
        ),
      );
    }
  }
  if (newest === null) return { lines, link: null };
  const pr = pullOfRef(newest.ref) ?? prOf(context, newest.ref);
  const branch = shortRef(newest.ref);
  const [what, path] =
    pr !== null
      ? ["pull request #" + String(pr), "/pull/" + String(pr) + "/files"]
      : [
          branch + " compared with " + entity.defaultBranch,
          "/compare?" +
            new URLSearchParams({
              base: entity.defaultBranch,
              head: branch,
            }).toString(),
        ];
  const text =
    others.size > 1
      ? "overlap: " +
        String(others.size) +
        " other branches change them; the newest is " +
        what
      : "overlap: see " + what;
  return { lines, link: { text: cut(text), path } };
}

// --- reads ---

/** Rows with their pull requests, newest push first (one indexed read per distinct ref, ≤ API_ROWS). */
function hitsOf(
  context: Context,
  rows: readonly OverlapSql.PathRow[],
): Overlap.Hit[] {
  const prs = new Map<string, number | null>();
  for (const r of rows)
    if (!prs.has(r.ref)) prs.set(r.ref, prOf(context, r.ref));
  // A ref that became the default branch keeps rows until its next fold or forget: not shown.
  const main = HEADS + context.entity.defaultBranch;
  // Nor saved work (ended/) indexed before it was left out: the next remeasure pass forgets it.
  return rows
    .filter((r) => r.ref !== main && !isEnded(r.ref))
    .map((r) => ({ ...r, pull: prs.get(r.ref) ?? null }))
    .toSorted((a, b) =>
      a.pushedAt !== b.pushedAt
        ? b.pushedAt - a.pushedAt
        : a.ref !== b.ref
          ? a.ref < b.ref
            ? -1
            : 1
          : a.path < b.path
            ? -1
            : a.path > b.path
              ? 1
              : 0,
    );
}

/** `GET /overlaps?ref=` (optionally one `path` of it): other work on its paths, its own line left out. */
function byRef(
  access: Repo.ContextAccess,
  ref: string,
  path: string | null,
): Overlap.Page {
  const { context } = access;
  const full = fullRef(ref);
  const rows = OverlapSql.selectOthersOfRef(
    context.sql,
    full,
    path,
    Overlap.API_ROWS + 1,
  );
  const more = rows.length > Overlap.API_ROWS;
  const sameLine = lineOf(context, full);
  const kept = rows.slice(0, Overlap.API_ROWS).filter((r) => !sameLine(r.ref));
  return { hits: hitsOf(context, kept), more };
}

/** `GET /overlaps?path=`: every piece of active work changing `path`. */
function byPath(access: Repo.ContextAccess, path: string): Overlap.Page {
  const rows = OverlapSql.selectOnPath(
    access.context.sql,
    path,
    Overlap.API_ROWS + 1,
  );
  return {
    hits: hitsOf(access.context, rows.slice(0, Overlap.API_ROWS)),
    more: rows.length > Overlap.API_ROWS,
  };
}

/** `GET /overlaps?pull=`: the pull page's "Also changing these files", one group per other ref. */
function forPull(access: Repo.ContextAccess, number: number): Overlap.Groups {
  const { context } = access;
  const row = PullsSql.selectRow(context.sql, number);
  if (row === undefined) return { groups: [], more: false };
  const groups = new Map<string, Overlap.Group & { paths: string[] }>();
  const page = byRef(access, ownRefOf(context, row), null);
  for (const h of page.hits) {
    if (h.pull === number) continue;
    const g = groups.get(h.ref) ?? {
      ref: h.ref,
      branch: h.ref.startsWith(HEADS) ? h.ref.slice(HEADS.length) : null,
      pull: h.pull,
      agentId: h.agentId,
      ownerId: h.ownerId,
      pushedAt: h.pushedAt,
      paths: [],
    };
    g.paths.push(h.path);
    groups.set(h.ref, g);
  }
  return {
    groups: [...groups.values()].map((g) => ({
      ...g,
      paths: g.paths.toSorted(),
    })),
    more: page.more,
  };
}

/** Other refs workOn examines at most: twice what a push hook is shown, for the ones left out. */
const WORK_REFS = 2 * PUSH_REFS;

/**
 * The other active work changing any of `paths`, which a push to `ref` by `actor` changed (a `push`
 * hook's `e.work`, pushhooks-events.ts): one group per other ref, newest push first, ≤ `refs` of
 * them, each with the shared paths read. Left out, as pushLines leaves them out: refs that aren't
 * live or open work at `now` (openWork: no push in OPEN_MS and no open pull request), refs whose rows on these paths are all `actor`'s own (land.ts lands from the lander's own
 * branch, which overlaps the landing whole), and, for a push to anything but the default branch,
 * its own line of work. A pull request into the default branch is exactly who should hear the
 * default branch moved under it, so there it counts. `more`: there was work past what was read
 * (more than LOOKUP_ROWS rows or LOOKUP_ROWS paths, or more than `refs` refs kept, or more than
 * WORK_REFS refs to examine).
 * Local SQL only: ≤ LOOKUP_ROWS rows, then a few indexed reads for each of ≤ WORK_REFS refs.
 */
function workOn(
  context: Context,
  ref: string,
  paths: readonly string[],
  actor: Repo.Actor | null,
  refs: number,
  now: number,
): { readonly groups: Overlap.Group[]; readonly more: boolean } {
  const { sql } = context;
  const asked = [...new Set(paths)];
  const rows = OverlapSql.selectOthersOn(
    sql,
    ref,
    asked.slice(0, LOOKUP_ROWS),
    LOOKUP_ROWS,
  );
  let more = asked.length > LOOKUP_ROWS || rows.length >= LOOKUP_ROWS;
  const byOther = new Map<string, OverlapSql.PathRow[]>();
  for (const r of rows) byOther.set(r.ref, [...(byOther.get(r.ref) ?? []), r]);
  const sameLine =
    ref === HEADS + context.entity.defaultBranch
      ? (): boolean => false
      : lineOf(context, ref);
  const newestFirst = [...byOther]
    .map(([other, mine]) => ({
      other,
      mine,
      at: Math.max(...mine.map((r) => r.pushedAt)),
    }))
    .toSorted((a, b) =>
      a.at !== b.at ? b.at - a.at : a.other < b.other ? -1 : 1,
    );
  // Refs past what's kept are examined only to tell whether one would have been kept, up to
  // WORK_REFS in all; past that, there may be more.
  if (newestFirst.length > WORK_REFS) more = true;
  const groups: Overlap.Group[] = [];
  for (const { other, mine, at } of newestFirst.slice(0, WORK_REFS)) {
    if (
      sameLine(other) ||
      !live(context, other) ||
      !openWork(context, other, at, now)
    )
      continue;
    if (actor !== null && mine.every((r) => r.agentId === actor.accountId))
      continue;
    if (groups.length >= refs) {
      more = true;
      break;
    }
    // Whoever last pushed the ref, which may be past the rows read here.
    const last = OverlapSql.selectRefPusher(sql, other);
    const newest = mine.reduce((a, b) => (b.pushedAt > a.pushedAt ? b : a));
    const pusher = last ?? newest;
    groups.push({
      ref: other,
      branch: other.startsWith(HEADS) ? other.slice(HEADS.length) : null,
      pull: prOf(context, other),
      agentId: pusher.agentId,
      ownerId: pusher.ownerId,
      pushedAt: pusher.pushedAt,
      paths: [...new Set(mine.map((r) => r.path))].toSorted(),
    });
  }
  return { groups, more };
}

export {
  workOn,
  pushLines,
  fitted,
  indexed,
  refMoved,
  foldStep,
  measured,
  pullClosed,
  pullMerged,
  sweep,
  remeasureStep,
  byRef,
  byPath,
  forPull,
};
