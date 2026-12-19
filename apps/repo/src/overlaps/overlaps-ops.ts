// The overlaps aspect's ops (MECHANISMS.md §5, "Overlaps, redesigned"): which open branches change
// the same paths, said when it can still change what someone does: in a push's answer and
// commit_files', and as one check run on each pull request, `overlaps`, by githost[bot]. An overlap
// is never a notification; the one notification here is the watch below. The check is neutral either way, its title saying what overlaps: an overlap isn't a
// failure, and a red dot for a busy file would teach everyone to read red as noise.
//
// - One row per open branch: the paths it changes against its base. A pull request's head branch is
//   measured by its merge/compute, merge-base(base tip, head)..head, from the mergeability call it
//   makes anyway (+0 subrequests): `measured` writes it, only when it changed. Any other branch's
//   row is rewritten by its own push (`refMoved`), from the paths the push's engine call answered.
// - The default branch moving queues the sweep, which measures every other branch whole against it,
//   SWEEP_PAGE per engine call: work it took in, by merge, squash or cherry-pick, stops showing, and a
//   branch with no row gets one.
// - A push's answer (`pushLines`) reads the PAGE most recently pushed branches, since nobody waits
//   for more than a page, and says when there were more.
// - The check is computed right after (`measured`, same transaction), and again when another pull
//   request's check gains or loses this one: each check compares its row with a page of PAGE
//   others (≤ PAGE + 1 rows read, whatever the number open); past a page it goes on in an
//   overlaps/check step, so no step grows with the number of branches. merge/compute runs when a
//   pull request opens, its head moves, its base moves, and when the merge gate finds its facts
//   stale: the times product asks for.
// - A check whose list of overlapping pull requests changed re-checks the ones that joined or left
//   it (at most 2 × LISTED, coalesced), so the first of two pull requests hears of the second
//   without a push. That re-check reads rows only, never the engine, and converges: a re-check that
//   finds the same list re-checks no one.
// - A pull request merged loses its row; one closed unmerged leaves its branch's row as open work
//   (IssuesOps.setState). Either way the pull requests its check named are checked again, so theirs
//   stop naming it at once.
// - Two branches that are one line of work (one is the other's base) never overlap: the upper one is
//   already measured against the lower one.
// - The watch: a file every agent works by (Overlaps.WATCHED) changed on the default branch, by a push
//   or a merged pull request, tells each agent with open work here once (overlaps/watched): the agents
//   among the PAGE most recently pushed branches, as the synchronous reads see them.
import { GITHOST_ID } from "@githost/directory/read";
import type { CodeActions } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Acts from "../acts/acts.ts";
import * as ActorRef from "../inbox/actor-ref.ts";
import type * as Inbox from "../inbox/inbox.ts";
import * as Notify from "../notify/notify.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as CiSql from "../ci/ci-sql.ts";
import { codeGrant } from "../code/code-ops.ts";
import type * as Ci from "../ci/ci.ts";
import * as RecordEvent from "../events/record.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { isEnded, ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as Overlaps from "./overlaps.ts";
import * as OverlapsSql from "./overlaps-sql.ts";

const HEADS = "refs/heads/";
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";

/** githost itself, as a check run's creator. */
const GITHOST: Repo.Actor = { accountId: GITHOST_ID, ownerId: null };

/** Where one pull request's check stands partway through the open branches' rows. */
interface Tally {
  /** The overlapping branches found so far, by ref, at most LISTED. */
  readonly found: readonly Overlaps.Found[];
  /** Overlapping branches found past LISTED. */
  readonly more: number;
  /** Other branches' rows compared so far. */
  readonly compared: number;
}

const EMPTY: Tally = { found: [], more: 0, compared: 0 };

/** The overlaps/check message: pull request `number`'s check, from rows after ref `after`. */
interface CheckMessage {
  readonly type: "overlaps/check";
  readonly number: number;
  /** The head the walk began at; a step finding another head stops (that head has its own). */
  readonly head: string;
  readonly after: string;
  readonly tally: Tally;
}

/**
 * overlaps/sweep: the default branch moved, so each branch that isn't a pull request's is measured
 * again against it, SWEEP_PAGE per step (one engine call), from ref `after`; a branch whose work the
 * default branch now holds loses its row. overlaps/measure: one branch measured whole (a force-push,
 * or a push whose paths weren't known). overlaps/pulls: the backfill's page of open pull requests,
 * after pull request `after`.
 */
type SweepMessage =
  | { readonly type: "overlaps/sweep"; readonly after: string }
  | { readonly type: "overlaps/pulls"; readonly after: number }
  | {
      readonly type: "overlaps/measure";
      readonly ref: string;
      readonly head: string;
    };

/**
 * overlaps/watched: `paths`, files every agent works by (Overlaps.WATCHED), changed on the default
 * branch `ref` at `oid` by `actor` at `at`: each agent with open work here is told once.
 */
interface WatchedMessage {
  readonly type: "overlaps/watched";
  readonly ref: string;
  readonly oid: string;
  readonly paths: readonly string[];
  readonly actor: Repo.Actor | null;
  readonly at: number;
}

/** A row's branch name, or null for refs/pull/<n>/head. Pure. */
const branchOf = (ref: string): string | null =>
  ref.startsWith(HEADS) ? ref.slice(HEADS.length) : null;

/** Whether `a` and `b` are one line of work: one's branch is the other's base. Pure. */
function oneLine(
  a: Pick<Overlaps.Row, "ref" | "baseRef">,
  b: Pick<Overlaps.Row, "ref" | "baseRef">,
): boolean {
  const ab = branchOf(a.ref);
  const bb = branchOf(b.ref);
  return (ab !== null && ab === b.baseRef) || (bb !== null && bb === a.baseRef);
}

/** `tally` with one page of rows compared against `me`. Pure. */
function tallied(
  me: Overlaps.Row,
  page: readonly Overlaps.Row[],
  tally: Tally,
): Tally {
  const mine = new Set(me.paths);
  const found = [...tally.found];
  let { more, compared } = tally;
  for (const other of page) {
    if (other.ref === me.ref) continue;
    compared++;
    if (oneLine(me, other)) continue;
    const both = other.paths.filter((p) => mine.has(p));
    if (both.length === 0) continue;
    if (found.length < Overlaps.LISTED)
      found.push({
        ref: other.ref,
        pull: other.pull,
        paths: both.slice(0, Overlaps.PATHS_SHOWN),
        count: both.length,
      });
    else more++;
  }
  return { found, more, compared };
}

const code = (p: string): string => "`" + p.replaceAll("`", "'") + "`";

/** How the output names an overlapping branch: its pull request, else its branch. Pure. */
const nameOf = (f: Overlaps.Found): string =>
  f.pull !== null ? "#" + String(f.pull) : (branchOf(f.ref) ?? f.ref);

/** The check run's title and summary. Pure but for `titleOf`, the pull requests' titles. */
function outputOf(
  me: Overlaps.Row,
  tally: Tally,
  titleOf: (number: number) => string | null,
): { readonly title: string; readonly summary: string } {
  if (me.wide === "unrelated")
    return {
      title: "Not measured: this branch shares no history with its base",
      summary:
        "Its head and its base have no commit in common, so what it changes can't be told apart " +
        "from everything it holds. Overlaps are measured again when its head or base moves.",
    };
  const notes: string[] = [];
  if (me.wide === "capped")
    notes.push(
      `This pull request changes more than ${String(Overlaps.CAP_PATHS)} files; only the first ` +
        `${String(Overlaps.CAP_PATHS)} by path are compared.`,
    );
  const compared =
    `Compared with ${String(tally.compared)} other open ` +
    (tally.compared === 1 ? "branch" : "branches") +
    ", each against its own base.";
  if (tally.found.length === 0)
    return {
      title: "No other open branch changes these files",
      summary: [compared, ...notes].join("\n\n"),
    };
  const names = tally.found.map(nameOf);
  const others = names.length - Overlaps.TITLE_NAMES + tally.more;
  const first = tally.found[0]?.paths[0];
  const files = new Set(tally.found.flatMap((f) => f.paths));
  const title =
    "Overlaps " +
    names.slice(0, Overlaps.TITLE_NAMES).join(", ") +
    (others > 0 ? ` and ${String(others)} more` : "") +
    (first === undefined
      ? ""
      : " on " +
        first +
        (files.size > 1 ? ` (+${String(files.size - 1)} files)` : ""));
  const lines = tally.found.map((f) => {
    const title = f.pull === null ? null : titleOf(f.pull);
    const rest = f.count - f.paths.length;
    return (
      "- " +
      (f.pull === null ? code(nameOf(f)) : nameOf(f)) +
      (title === null ? "" : " " + title) +
      ": " +
      f.paths.map(code).join(", ") +
      (rest > 0 ? ` and ${String(rest)} more` : "")
    );
  });
  if (tally.more > 0)
    lines.push(
      `- and ${String(tally.more)} more open branches changing some of these files`,
    );
  return {
    title: title.slice(0, 1024),
    summary: [
      "Other open work changes some of the same files:",
      lines.join("\n"),
      compared,
      ...notes,
    ].join("\n\n"),
  };
}

/** The open pull request `number` at `head`, or undefined when it's closed, merged or moved on. */
function openAt(
  sql: Repo.Context["sql"],
  number: number,
  head: string,
): ReturnType<typeof PullsSql.selectRow> {
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined || pull.headOid !== head || pull.mergedAt !== null)
    return undefined;
  return IssuesSql.selectRow(sql, number)?.state === "open" ? pull : undefined;
}

/** Queue pull request `number`'s check from the start, unless that one is queued already. */
function requestCheck(
  context: Repo.Context,
  number: number,
  now: number,
): void {
  const row = OverlapsSql.selectByPull(context.sql, number);
  if (row === undefined) return;
  QueueSql.ensure(
    context.sql,
    {
      type: "overlaps/check",
      number,
      head: row.headOid,
      after: "",
      tally: EMPTY,
    } satisfies CheckMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * Write pull request `number`'s check run at `me`'s head: githost[bot]'s `overlaps`, completed and
 * neutral. Updates the one it made there already, and writes nothing when the words are the same
 * (rule 3); records checks.completed when it writes. Then re-checks the pull requests that joined or
 * left its list.
 */
function finish(
  access: Repo.ContextAccess,
  me: Overlaps.Row,
  tally: Tally,
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  const words = outputOf(
    me,
    tally,
    (n) => IssuesSql.selectRow(sql, n)?.title ?? null,
  );
  const output: Ci.CheckOutput = {
    title: words.title,
    summary: words.summary,
    text: null,
    annotations: 0,
    annotationsDropped: 0,
  };
  const before = CiSql.selectCheckNamed(
    sql,
    repoId,
    me.headOid,
    Overlaps.CHECK_NAME,
  );
  const ours =
    before?.kind === "check" && before.creator.accountId === GITHOST_ID
      ? before
      : undefined;
  let written: Ci.CheckVal | undefined;
  if (ours === undefined)
    written = CiSql.insertCheck(
      sql,
      repoId,
      {
        kind: "check",
        headOid: me.headOid,
        headBranch: branchOf(me.ref),
        name: Overlaps.CHECK_NAME,
        creator: GITHOST,
        status: "completed",
        conclusion: "neutral",
        detailsUrl: null,
        externalId: null,
        startedAt: now,
        completedAt: now,
        output,
      },
      now,
    );
  else if (
    ours.output.title !== output.title ||
    ours.output.summary !== output.summary ||
    ours.conclusion !== "neutral"
  )
    written = CiSql.updateCheck(
      sql,
      repoId,
      ours,
      {
        status: "completed",
        conclusion: "neutral",
        detailsUrl: ours.detailsUrl,
        externalId: ours.externalId,
        startedAt: ours.startedAt ?? now,
        completedAt: now,
        output,
      },
      now,
    );
  if (written !== undefined) {
    RecordEvent.event(
      context,
      {
        type: "checks.completed",
        actor: GITHOST,
        subject: { kind: "check", id: String(written.checkId) },
        payload: {
          name: written.name,
          headOid: written.headOid,
          status: written.status,
          conclusion: written.conclusion,
        },
      },
      now,
      // githost's own, so no one's act, and it sets no mod off (PushHooksOps.recorded).
      { act: Acts.NOBODY },
    );
    MergeQueueOps.checksChanged(
      access,
      MergeQueuePath.domainPath,
      me.headOid,
      now,
    );
  }
  // The pull requests that joined or left the list hear of it: theirs name this one now, or no longer.
  const listed = tally.found
    .flatMap((f) => (f.pull === null ? [] : [f.pull]))
    .toSorted((a, b) => a - b);
  const was = new Set(me.listed);
  const is = new Set(listed);
  OverlapsSql.setListed(sql, me.ref, listed);
  for (const n of [...listed, ...me.listed])
    if (was.has(n) !== is.has(n)) requestCheck(context, n, now);
}

/**
 * One step of pull request `number`'s check at `head`: a page of other rows after `after` tallied,
 * then the next page queued, or the check written. Local SQL only: ≤ PAGE + 1 rows read, plus the
 * check's own and at most LISTED titles at the end. In the caller's transaction.
 */
function checkStep(
  access: Repo.ContextAccess,
  number: number,
  head: string,
  after: string,
  tally: Tally,
  now: number,
): void {
  const { sql } = access.context;
  const me = OverlapsSql.selectByPull(sql, number);
  if (me === undefined || me.headOid !== head) return;
  if (openAt(sql, number, head) === undefined) return;
  if (me.wide === "unrelated") {
    finish(access, me, EMPTY, now);
    return;
  }
  const page = OverlapsSql.selectPage(sql, after, Overlaps.PAGE + 1);
  const next = tallied(me, page.slice(0, Overlaps.PAGE), tally);
  const last = page[Overlaps.PAGE - 1];
  if (page.length > Overlaps.PAGE && last !== undefined) {
    QueueSql.enqueue(
      sql,
      {
        type: "overlaps/check",
        number,
        head,
        after: last.ref,
        tally: next,
      } satisfies CheckMessage,
      { priority: Queue.PRIORITY_BACKGROUND },
    );
    return;
  }
  finish(access, me, next, now);
}

/** What the engine's mergeability call answers for `paths`. */
interface Measure {
  readonly paths: readonly string[];
  readonly truncated: boolean;
  readonly unrelated?: true | undefined;
}

/**
 * merge/compute measured pull request `number` at `head`: what it changes against its base (the
 * engine's mergeability `paths`). Its head branch's row written when it changed, then its check, in
 * one transaction. A head that moved meanwhile, or a pull request closed, records nothing.
 */
function measured(
  access: Repo.ContextAccess,
  number: number,
  head: string,
  measure: Measure,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const pull = openAt(context.sql, number, head);
    if (pull === undefined) return;
    const own =
      pull.headRepoId === context.entity.repoId && pull.topic === null;
    const ref = own
      ? HEADS + pull.headRef
      : "refs/pull/" + String(number) + "/head";
    const sorted = [...measure.paths].toSorted();
    const unrelated = measure.unrelated === true;
    // Whoever last moved the branch, as its log says, who may not be who opened the pull request. A
    // fork's head has no log here, so the pull request's author stands in.
    const move = RefsSql.lastMove(context.sql, ref);
    const author = IssuesSql.selectRow(context.sql, number);
    OverlapsSql.putMeasure(context.sql, {
      ref,
      baseRef: pull.baseRef,
      headOid: head,
      paths: unrelated ? [] : sorted.slice(0, Overlaps.CAP_PATHS),
      wide: unrelated
        ? "unrelated"
        : measure.truncated || sorted.length > Overlaps.CAP_PATHS
          ? "capped"
          : null,
      pull: number,
      pushedAt: move?.at ?? now,
      agentId: move === null ? (author?.authorId ?? null) : move.agentId,
      ownerId: move === null ? (author?.authorOwnerId ?? null) : move.ownerId,
    });
    checkStep(access, number, head, "", EMPTY, now);
  });
}

/**
 * Pull request `number` closed or merged (IssuesOps.setState, in its transaction): merged, its row
 * goes; closed, its branch stays open work. The pull requests its check named are checked again.
 * O(LISTED).
 */
function pullClosed(
  access: Repo.ContextAccess,
  number: number,
  merged: boolean,
  now: number,
): void {
  const { context } = access;
  for (const n of OverlapsSql.releasePull(context.sql, number, merged))
    requestCheck(context, n, now);
}

/** overlaps/check: one step of a pull request's check (checkStep), in a transaction. */
function receiveCheck(
  access: Repo.ContextAccess,
  message: CheckMessage,
  now: number,
): void {
  access.context.storage.transactionSync(() => {
    checkStep(
      access,
      message.number,
      message.head,
      message.after,
      message.tally,
      now,
    );
  });
}

// ---- pushes ----

/** Whether `ref` is a branch whose push keeps a row: not the default, the merge queue's, or saved work. */
function pushedBranch(context: Repo.Context, ref: string): boolean {
  return (
    ref.startsWith(HEADS) &&
    ref !== HEADS + context.entity.defaultBranch &&
    !ref.startsWith(QUEUE_REFS) &&
    !isEnded(ref)
  );
}

/** Queue branch `ref`'s whole measure at `head` (coalesced per ref and head). */
function requestMeasure(
  context: Repo.Context,
  ref: string,
  head: string,
  now: number,
): void {
  QueueSql.ensure(
    context.sql,
    { type: "overlaps/measure", ref, head } satisfies SweepMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** Queue the sweep from the first branch (coalesced). */
function requestSweep(context: Repo.Context, now: number): void {
  QueueSql.ensure(
    context.sql,
    { type: "overlaps/sweep", after: "" } satisfies SweepMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * What a branch changes once `command` moved it, as far as its push says: a new branch's paths are
 * the engine's whole set already (overlap.rs `fork`); an update's are what this push changed,
 * joined to what its row held, less what it set back to its base's version. Pure.
 */
function joined(
  row: Overlaps.Row | undefined,
  command: Refs.Command,
  changed: Refs.Changed,
): Pick<Overlaps.Row, "paths" | "wide"> {
  const before = command.old === ZERO_OID ? undefined : row;
  const held = new Set(before?.paths);
  const reverted = new Set(changed.reverted);
  for (const p of changed.paths) if (!reverted.has(p)) held.add(p);
  for (const p of reverted) held.delete(p);
  const sorted = [...held].toSorted();
  return {
    paths: sorted.slice(0, Overlaps.CAP_PATHS),
    wide:
      changed.truncated ||
      sorted.length > Overlaps.CAP_PATHS ||
      before?.wide === "capped"
        ? "capped"
        : null,
  };
}

/**
 * A ref moved (RefsOps.apply, in its transaction; O(1), local SQL). A branch's push rewrites only
 * its own row, against its merge base with the default branch (`joined`). A force-push, or a push
 * whose paths aren't known, is measured whole in a queued step. A pull request's branch is its
 * merge/compute's to measure. A deleted branch's row goes. The default branch moving queues the
 * sweep, which drops the branches whose work it now holds.
 */
function refMoved(
  access: Repo.ContextAccess,
  write: Refs.Write,
  command: Refs.Command,
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const ref = command.name;
  if (ref === HEADS + context.entity.defaultBranch) {
    if (command.new === ZERO_OID) return;
    requestSweep(context, now);
    // A merge's write doesn't say what it changed: pullMerged tells of those.
    const changed = command.changed ?? null;
    if (changed !== null) {
      const reverted = new Set(changed.reverted);
      requestWatched(
        context,
        ref,
        command.new,
        changed.paths.filter((p) => !reverted.has(p)),
        Acts.actorOf(write.act),
        now,
      );
    }
    return;
  }
  if (!pushedBranch(context, ref)) return;
  if (command.new === ZERO_OID) {
    const gone = OverlapsSql.deleteBranch(sql, ref);
    for (const n of gone?.listed ?? []) requestCheck(context, n, now);
    return;
  }
  const row = OverlapsSql.selectBranch(sql, ref);
  if (row !== undefined && row.pull !== null) return;
  const changed = command.changed ?? null;
  // A rewrite (undefined counts as one) or an update with no row to join to isn't the whole set.
  const whole =
    command.old === ZERO_OID || (command.forced === false && row !== undefined);
  if (changed === null || !whole)
    requestMeasure(context, ref, command.new, now);
  if (changed === null) return;
  const next = joined(row, command, changed);
  OverlapsSql.putMeasure(sql, {
    ref,
    baseRef: context.entity.defaultBranch,
    headOid: command.new,
    ...next,
    pull: null,
    pushedAt: now,
    agentId: write.act.accountId,
    ownerId: write.act.ownerId,
  });
  recordFound(
    context,
    write,
    ref,
    command.old === ZERO_OID ? [] : (row?.paths ?? []),
    next.paths,
    now,
  );
}

/** Shared paths a feed row names at most; pathsTotal says how many there were. */
const FOUND_PATHS = 20;

/**
 * The feed's row for a push that newly overlaps others' open work (overlap.found): one per push,
 * never one per pair, and none for a push that only goes on overlapping what its branch already did.
 * It says what happened at that push, so it's dated like any feed row and claims nothing about now.
 * Only paths the push added to its branch's row can begin an overlap, so a push that added none reads
 * nothing; one that did reads the PAGE most recently pushed branches once (≤ PAGE + 1 rows).
 * Names the first branch it newly overlaps, newest push first, and how many more.
 */
function recordFound(
  context: Repo.Context,
  write: Refs.Write,
  ref: string,
  before: readonly string[],
  after: readonly string[],
  now: number,
): void {
  const had = new Set(before);
  if (after.every((p) => had.has(p))) return;
  const actor = Acts.actorOf(write.act);
  const me: Asking = { ref, baseRef: context.entity.defaultBranch };
  const recent = recentOf(context);
  const was = new Set(sharing(recent, me, had).map((s) => s.row.ref));
  const found = sharing(recent, me, new Set(after)).filter(
    (s) => !was.has(s.row.ref) && othersWork(s.row, actor, now),
  );
  const first = found[0];
  if (first === undefined) return;
  RecordEvent.event(
    context,
    {
      type: "overlap.found",
      actor,
      subject: { kind: "ref", id: ref },
      payload: {
        ref,
        otherRef: first.row.ref,
        paths: first.paths.slice(0, FOUND_PATHS),
        pathsTotal: first.paths.length,
        pull: null,
        otherPull: first.row.pull,
        other: { agentId: first.row.agentId, ownerId: first.row.ownerId },
        more: found.length - 1,
      },
    },
    now,
    { act: Acts.NOBODY },
  );
}

// ---- the watch: a file every agent works by changed on the default branch ----

/** `changed` moved on the default branch `ref`: if it holds a watched file, one queued step tells of it. O(1). */
function requestWatched(
  context: Repo.Context,
  ref: string,
  oid: string,
  changed: readonly string[],
  actor: Repo.Actor | null,
  at: number,
): void {
  const paths = changed.filter((p) => Overlaps.WATCHED.includes(p));
  if (paths.length === 0) return;
  QueueSql.enqueue(
    context.sql,
    {
      type: "overlaps/watched",
      ref,
      oid,
      paths,
      actor,
      at,
    } satisfies WatchedMessage,
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * Pull request `number` merged into `baseRef` (as the pull stores it, short or full;
 * PullsOps.recordMerged, in its transaction): the watched files its row holds changed there, by
 * `merged.by`. Its row is read before the merge releases it. One seek.
 */
function pullMerged(
  context: Repo.Context,
  number: number,
  baseRef: string,
  merged: {
    readonly by: Repo.Actor;
    readonly oid: string;
    readonly at: number;
  },
): void {
  const base = baseRef.startsWith("refs/") ? baseRef : HEADS + baseRef;
  if (base !== HEADS + context.entity.defaultBranch) return;
  const row = OverlapsSql.selectByPull(context.sql, number);
  if (row === undefined) return;
  requestWatched(context, base, merged.oid, row.paths, merged.by, merged.at);
}

/**
 * overlaps/watched: each agent with open work here (othersWork: an open pull request, or pushed to
 * within OPEN_MS) among the PAGE most recently pushed branches is told once, never whoever changed
 * the file, nor a person. ≤ PAGE + 1 rows read and ≤ PAGE outbox puts, whatever the number open.
 */
function watchedStep(
  context: Repo.Context,
  message: WatchedMessage,
  now: number,
): void {
  const { entity } = context;
  const actor = message.actor;
  const agents = [
    ...new Set(
      recentOf(context).rows.flatMap((r) =>
        r.agentId !== null &&
        ActorRef.actorRef(r.agentId, r.ownerId).kind === "Bot" &&
        othersWork(r, actor, message.at)
          ? [r.agentId]
          : [],
      ),
    ),
  ];
  if (agents.length === 0) return;
  const box = ReplicationOps.inboxOutbox(context, entity, now);
  const by: Inbox.ActorRef | null =
    actor === null ? null : ActorRef.actorRef(actor.accountId, actor.ownerId);
  for (const agentId of agents) {
    const delivery: Inbox.Delivery = {
      event: "r" + String(entity.repoId) + ".w" + message.oid,
      repo: {
        repoId: entity.repoId,
        tenantId: entity.tenantId,
        visibility: entity.visibility,
      },
      subject: {
        type: "Commit",
        title:
          message.paths.join(", ") +
          " changed on " +
          (branchOf(message.ref) ?? message.ref) +
          " (" +
          message.oid.slice(0, 7) +
          ")",
        url: "/repos/" + String(entity.repoId) + "/commits/" + message.oid,
      },
      reason: "subscribed",
      involved: null,
      actor: by,
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      admin: false,
      at: message.at,
    };
    box.put(Notify.inboxDest(agentId), {
      type: "inbox/delivery",
      at: message.at,
      delivery,
    });
  }
}

/** overlaps/watched, in a transaction. */
function receiveWatched(
  access: Repo.ContextAccess,
  message: WatchedMessage,
  now: number,
): void {
  access.context.storage.transactionSync(() => {
    watchedStep(access.context, message, now);
  });
}

// ---- the synchronous reads: a push's line, GET /overlaps, a hook's e.work ----

/** What the synchronous reads compare with: the PAGE most recently pushed open branches. */
interface Recent {
  readonly rows: readonly Overlaps.Row[];
  /** There are older open branches, which weren't compared. */
  readonly older: boolean;
}

/** ≤ PAGE + 1 rows read, whatever the number open. */
function recentOf(context: Repo.Context): Recent {
  const rows = OverlapsSql.selectRecent(context.sql, Overlaps.PAGE + 1);
  const main = HEADS + context.entity.defaultBranch;
  return {
    // A branch made the default keeps its row until it moves or goes: no longer work in progress.
    rows: rows.slice(0, Overlaps.PAGE).filter((r) => r.ref !== main),
    older: rows.length > Overlaps.PAGE,
  };
}

/** A branch as the reads ask about it: enough to leave out itself and its own line of work. */
type Asking = Pick<Overlaps.Row, "ref" | "baseRef">;

/** Another branch, and the paths it shares with those asked about, sorted. */
interface Sharing {
  readonly row: Overlaps.Row;
  readonly paths: readonly string[];
}

/** The rows of `recent` sharing any of `paths`, newest first; not `me` nor its line of work. Pure. */
function sharing(
  recent: Recent,
  me: Asking | null,
  paths: ReadonlySet<string>,
): Sharing[] {
  return recent.rows.flatMap((row) => {
    if (me !== null && (row.ref === me.ref || oneLine(me, row))) return [];
    const both = row.paths.filter((p) => paths.has(p));
    return both.length === 0 ? [] : [{ row, paths: both }];
  });
}

/**
 * Whether `row` is open work someone else is doing, which a push and e.work tell of unasked: not
 * `actor`'s own (they know it, and a mirror's one identity pushes every branch), and with a pull
 * request open or pushed within OPEN_MS. Pure.
 */
const othersWork = (
  row: Overlaps.Row,
  actor: Repo.Actor | null,
  now: number,
): boolean =>
  (actor === null || row.agentId !== actor.accountId) &&
  (row.pull !== null || row.pushedAt >= now - Overlaps.OPEN_MS);

const groupOf = ({ row, paths }: Sharing): Overlaps.Group => ({
  ref: row.ref,
  branch: branchOf(row.ref),
  pull: row.pull,
  agentId: row.agentId,
  ownerId: row.ownerId,
  pushedAt: row.pushedAt,
  paths,
});

/** One hit per shared path, newest branch first, at most API_ROWS. Pure. */
function pageOf(recent: Recent, found: readonly Sharing[]): Overlaps.Page {
  const hits = found.flatMap(({ row, paths }) =>
    paths.map((path): Overlaps.Hit => ({
      path,
      ref: row.ref,
      pull: row.pull,
      agentId: row.agentId,
      ownerId: row.ownerId,
      pushedAt: row.pushedAt,
    })),
  );
  return {
    hits: hits.slice(0, Overlaps.API_ROWS),
    more: recent.older || hits.length > Overlaps.API_ROWS,
    older: recent.older,
  };
}

/**
 * `GET /overlaps?ref=` (with `path`, only that one of its paths): the other open branches changing
 * what `ref` (a full ref, or a branch's name) changes. ≤ PAGE + 2 rows read.
 */
function byRef(
  access: Repo.ContextAccess,
  ref: string,
  path: string | null,
): Overlaps.Page {
  const { context } = access;
  const me = OverlapsSql.selectBranch(
    context.sql,
    ref.startsWith("refs/") ? ref : HEADS + ref,
  );
  if (me === undefined) return { hits: [], more: false, older: false };
  const recent = recentOf(context);
  const paths = me.paths.filter((p) => path === null || p === path);
  return pageOf(recent, sharing(recent, me, new Set(paths)));
}

/** `GET /overlaps?path=`: every open branch changing `path`. ≤ PAGE + 1 rows read. */
function byPath(access: Repo.ContextAccess, path: string): Overlaps.Page {
  const recent = recentOf(access.context);
  return pageOf(recent, sharing(recent, null, new Set([path])));
}

/** `GET /overlaps?pull=`: the other open branches changing what pull request `number` changes, at most LISTED. ≤ PAGE + 2 rows read. */
function forPull(access: Repo.ContextAccess, number: number): Overlaps.Groups {
  const { context } = access;
  const me = OverlapsSql.selectByPull(context.sql, number);
  if (me === undefined) return { groups: [], more: false };
  const recent = recentOf(context);
  const found = sharing(recent, me, new Set(me.paths));
  return {
    groups: found.slice(0, Overlaps.LISTED).map(groupOf),
    more: recent.older || found.length > Overlaps.LISTED,
  };
}

/**
 * The work a push hook hears of (`e.work`): others' open work (othersWork) changing any of `paths`,
 * which a push to `ref` changed; newest first, at most `refs`. A branch's own line of work is left
 * out; a push to the default branch hears the pull requests into it, which are exactly who should
 * know it moved. ≤ PAGE + 2 rows read.
 */
function workOn(
  context: Repo.Context,
  ref: string,
  paths: readonly string[],
  actor: Repo.Actor | null,
  refs: number,
  now: number,
): Overlaps.Groups {
  const main = context.entity.defaultBranch;
  const me =
    ref === HEADS + main
      ? null
      : (OverlapsSql.selectBranch(context.sql, ref) ?? { ref, baseRef: main });
  const recent = recentOf(context);
  const found = sharing(recent, me, new Set(paths)).filter(({ row }) =>
    othersWork(row, actor, now),
  );
  return {
    groups: found.slice(0, refs).map(groupOf),
    more: recent.older || found.length > refs,
  };
}

/** Lines a push's report gives overlaps at most, and each line's length. */
const PUSH_LINES = 5;
const LINE_CHARS = 200;
/** Branches of one push answered, at most (git-receive's report lists the rest without them). */
const PUSH_BRANCHES = 5;

const cut = (line: string): string =>
  line.length <= LINE_CHARS ? line : line.slice(0, LINE_CHARS - 1) + "…";

/** How long ago `at` was, as a line says it: "just now", "5 min ago", "3 h ago", "2 days ago". Pure. */
function agoOf(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return String(min) + " min ago";
  const h = Math.floor(min / 60);
  return h < 48
    ? String(h) + " h ago"
    : String(Math.floor(h / 24)) + " days ago";
}

/**
 * What `command` left its branch, or its proposal (refs/pull/<n>/head, from a refs/for push),
 * changing: its row, joined with this push where merge/compute hasn't measured it yet. Null when
 * nothing is known. ≤ 2 rows read.
 */
function pushed(
  context: Repo.Context,
  command: Refs.Command,
): (Asking & Pick<Overlaps.Row, "paths">) | null {
  const { sql, entity } = context;
  const row = OverlapsSql.selectBranch(sql, command.name);
  if (row?.headOid === command.new) return row;
  const n = /^refs\/pull\/(\d+)\/head$/.exec(command.name)?.[1];
  const changed = command.changed ?? null;
  if (changed === null) return row ?? null;
  return {
    ref: command.name,
    baseRef:
      row?.baseRef ??
      (n === undefined
        ? undefined
        : PullsSql.selectRow(sql, Number(n))?.baseRef) ??
      entity.defaultBranch,
    paths: joined(row, command, changed).paths,
  };
}

/**
 * What a push answers on its `remote:` lines (§5): for each branch it moved, others' open work
 * (othersWork) changing the same files, "also changing these files: <branch> (#<pull request>), by <login>, pushed 5 min ago: <path>",
 * from one page of the PAGE most recently pushed open branches (≤ PAGE + 1 rows read ≤ 2 per
 * branch and one per line for its pusher's login, nothing written), then a link to the first, and when there are more open branches than
 * the page, where the whole answer is: the pull request's `overlaps` check. Call it after
 * RefsOps.apply.
 */
function pushLines(
  context: Repo.Context,
  commands: readonly Refs.Command[],
  actor: Repo.Actor | null,
  now: number,
): {
  readonly lines: string[];
  readonly link: { readonly text: string; readonly path: string } | null;
} {
  const mine = commands
    .filter(
      (c) =>
        c.new !== ZERO_OID &&
        (pushedBranch(context, c.name) || c.name.startsWith("refs/pull/")),
    )
    .slice(0, PUSH_BRANCHES)
    .flatMap((c) => pushed(context, c) ?? []);
  if (mine.length === 0) return { lines: [], link: null };
  const recent = recentOf(context);
  // Each other branch once, however many of the push's branches it overlaps.
  const told = new Map<string, Sharing>();
  for (const me of mine)
    for (const s of sharing(recent, me, new Set(me.paths)))
      if (!told.has(s.row.ref) && othersWork(s.row, actor, now))
        told.set(s.row.ref, s);
  const found = [...told.values()];
  const room = PUSH_LINES - 1 - (recent.older ? 1 : 0);
  const shown = found.length > room ? room - 1 : room;
  const lines = found.slice(0, shown).map(({ row, paths }) => {
    const branch = branchOf(row.ref);
    const pull = row.pull === null ? "" : "#" + String(row.pull);
    const where =
      branch === null ? pull : branch + (pull === "" ? "" : " (" + pull + ")");
    const login =
      row.agentId === null
        ? null
        : RefsSql.selectPusherLogin(context.sql, row.ref, row.agentId);
    return cut(
      "also changing these files: " +
        where +
        (login === null ? "" : ", by " + login) +
        ", pushed " +
        agoOf(row.pushedAt, now) +
        ": " +
        (paths[0] ?? "") +
        (paths.length > 1 ? " and " + String(paths.length - 1) + " more" : ""),
    );
  });
  if (found.length > shown)
    lines.push(
      "also changing these files: " +
        String(found.length - shown) +
        " more branches",
    );
  if (recent.older)
    lines.push(
      `overlaps: compared with the ${String(Overlaps.PAGE)} most recently pushed open branches; ` +
        "a pull request's overlaps check compares every one",
    );
  const first = found[0]?.row;
  if (first === undefined) return { lines, link: null };
  const main = context.entity.defaultBranch;
  const [what, path] =
    first.pull !== null
      ? [
          "pull request #" + String(first.pull),
          "/pull/" + String(first.pull) + "/files",
        ]
      : [
          String(branchOf(first.ref)) + " compared with " + main,
          "/compare?" +
            new URLSearchParams({
              base: main,
              head: String(branchOf(first.ref)),
            }).toString(),
        ];
  return {
    lines,
    link: { text: cut("also changing these files: see " + what), path },
  };
}

// ---- the sweep ----

type Held = CodeActions["overlap-paths"]["answer"]["answers"][number];

/** One branch asked of the engine: its ref and the head measured, and whether it had a row. */
interface Asked {
  readonly ref: string;
  readonly head: string;
  readonly had: boolean;
}

/**
 * Branches measured whole against the default tip: a row kept, made (a branch with none: the
 * backfill), or gone when the tip holds its work. Each guarded: a branch that moved or became a
 * pull request's since it was read is left to that.
 */
function applyHeld(
  context: Repo.Context,
  asked: readonly Asked[],
  answers: readonly Held[],
  now: number,
): void {
  const { sql } = context;
  asked.forEach(({ ref, head, had }, i) => {
    const a = answers[i];
    if (a === undefined || a === null || "error" in a) return;
    if (a.unrelated !== true && a.paths.length === 0 && !a.truncated) {
      // Its work is all in the default branch (merged, squashed, cherry-picked): not open work.
      const gone = OverlapsSql.deleteBranch(sql, ref, head);
      for (const n of gone?.listed ?? []) requestCheck(context, n, now);
      return;
    }
    const sorted = a.unrelated === true ? [] : [...a.paths].toSorted();
    const paths = sorted.slice(0, Overlaps.CAP_PATHS);
    const wide =
      a.unrelated === true
        ? "unrelated"
        : a.truncated || sorted.length > Overlaps.CAP_PATHS
          ? "capped"
          : null;
    if (had) {
      OverlapsSql.keepMeasured(sql, ref, head, paths, wide);
      return;
    }
    // The backfill: a branch with no row yet, still at the head measured.
    if (
      RefsSql.select(sql, ref)?.oid !== head ||
      OverlapsSql.selectBranch(sql, ref) !== undefined
    )
      return;
    const move = RefsSql.lastMove(sql, ref);
    OverlapsSql.putMeasure(sql, {
      ref,
      baseRef: context.entity.defaultBranch,
      headOid: head,
      paths,
      wide,
      pull: null,
      pushedAt: move?.at ?? 0,
      agentId: move?.agentId ?? null,
      ownerId: move?.ownerId ?? null,
    });
  });
}

/** One engine call: what each of `asked` holds against `tip` (overlap-paths, ≤ SWEEP_PAGE pairs). */
async function heldAgainst(
  context: Repo.Context,
  tip: string,
  asked: readonly Asked[],
): Promise<readonly Held[]> {
  const a = await context.ports.engine.code<
    CodeActions["overlap-paths"]["answer"]
  >(await codeGrant(context, null), "overlap-paths", {
    pairs: asked.map((x) => ({ ours: tip, theirs: x.head })),
    paths: Overlaps.CAP_PATHS + 1,
  });
  if (!a.ok) throw new Error("overlap-paths answered " + String(a.status));
  return a.value.answers;
}

/**
 * Once per repository, at a wake: what was open before rows were kept gets its rows, a page per
 * queued step. Branches by the sweep; pull requests by their own merge/compute (pullsStep). Missing
 * rows only hide overlaps, so nothing here may stop a repository from starting: a throw is logged,
 * the mark undone with it, and the next wake tries again. One read once it's done.
 */
function backfill(context: Repo.Context, now: number): void {
  const { sql } = context;
  try {
    if (OverlapsSql.backfilled(sql)) return;
    context.storage.transactionSync(() => {
      OverlapsSql.setBackfilled(sql, now);
      requestSweep(context, now);
      QueueSql.ensure(
        sql,
        { type: "overlaps/pulls", after: 0 } satisfies SweepMessage,
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    });
  } catch (error) {
    console.error(
      "overlaps: the backfill wasn't queued:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** One step of overlaps/pulls: merge/compute asked for ≤ SWEEP_PAGE open pull requests, and the next page queued. */
function pullsStep(
  access: Repo.ContextAccess,
  after: number,
  now: number,
): void {
  const { sql, storage } = access.context;
  storage.transactionSync(() => {
    const page = MergeSql.selectOpenAfter(sql, after, Overlaps.SWEEP_PAGE);
    for (const { number } of page) MergeOps.requestCompute(access, number, now);
    const last = page.at(-1);
    if (page.length === Overlaps.SWEEP_PAGE && last !== undefined)
      QueueSql.enqueue(
        sql,
        { type: "overlaps/pulls", after: last.number } satisfies SweepMessage,
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/** Whether branch `ref` is an open pull request's head here. One indexed read. */
const headsPull = (context: Repo.Context, ref: string): boolean =>
  PullsSql.selectOpenPullsWithHead(
    context.sql,
    context.entity.repoId,
    ref.slice(HEADS.length),
    1,
  ).length > 0;

/**
 * One step of overlaps/sweep or overlaps/measure: a page of ≤ SWEEP_PAGE branch refs and their rows
 * read (one row for a measure), one engine call (none when nothing is asked), then each answer
 * applied in a transaction and the sweep's next page queued. The sweep walks the branches, not the
 * rows, so it also makes the rows of branches that have none (the backfill and a restore
 * queue it for that), a page at a time.
 */
async function sweepStep(
  access: Repo.ContextAccess,
  message: SweepMessage,
  now: number,
): Promise<void> {
  if (message.type === "overlaps/pulls") {
    pullsStep(access, message.after, now);
    return;
  }
  const { context } = access;
  const { sql } = context;
  const tip = RefsSql.select(sql, HEADS + context.entity.defaultBranch)?.oid;
  if (tip === undefined) return;
  let asked: Asked[];
  let last: string | null = null;
  if (message.type === "overlaps/measure") {
    const row = OverlapsSql.selectBranch(sql, message.ref);
    asked =
      row === undefined || row.headOid !== message.head || row.pull !== null
        ? []
        : [{ ref: row.ref, head: row.headOid, had: true }];
  } else {
    // A page of the branches themselves, so one with no row yet gets one (the backfill).
    const refs = RefsSql.selectMany(sql, {
      prefix: HEADS,
      after: message.after,
      limit: Overlaps.SWEEP_PAGE,
    });
    if (refs.length === Overlaps.SWEEP_PAGE) last = refs.at(-1)?.name ?? null;
    asked = refs
      .filter((r) => pushedBranch(context, r.name))
      .flatMap((r) => {
        const row = OverlapsSql.selectBranch(sql, r.name);
        // An open pull request's branch is its merge/compute's to measure, against its own base.
        return (
          row === undefined ? headsPull(context, r.name) : row.pull !== null
        )
          ? []
          : [{ ref: r.name, head: r.oid, had: row !== undefined }];
      });
  }
  const answers =
    asked.length === 0 ? [] : await heldAgainst(context, tip, asked);
  context.storage.transactionSync(() => {
    applyHeld(context, asked, answers, now);
    if (last !== null)
      QueueSql.enqueue(
        sql,
        { type: "overlaps/sweep", after: last } satisfies SweepMessage,
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

export type { CheckMessage, SweepMessage, WatchedMessage, Tally, Measure };
export {
  measured,
  pullClosed,
  pullMerged,
  receiveCheck,
  receiveWatched,
  refMoved,
  requestSweep,
  backfill,
  pushLines,
  byRef,
  byPath,
  forPull,
  workOn,
  sweepStep,
  tallied,
  outputOf,
  oneLine,
};
