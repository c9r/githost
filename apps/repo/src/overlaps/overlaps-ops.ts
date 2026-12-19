// The overlaps aspect's ops (MECHANISMS.md §5, "Overlaps, redesigned"; product requirements §5:
// right when a pull request is opened, reviewed or landed, and when an agent asks; never a
// notification). Which open branches change the same paths reaches people and agents as one check
// run on each pull request, `overlaps`, by githost[bot]: neutral either way, its title saying what
// overlaps (hooks-lead, 2026-12-17: an overlap isn't a failure, and a red dot for a busy file would
// teach everyone to read red as noise).
//
// - One row per open branch: the paths it changes against its base. A pull request's head branch is
//   measured by its merge/compute, merge-base(base tip, head)..head, from the mergeability call it
//   makes anyway (+0 subrequests): `measured` writes it, only when it changed. What the base already
//   took in (a merge of the branch, the base merged into it) is behind the merge base and never
//   counts, so landed work stops showing without a prune.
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
import { GITHOST_ID } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Acts from "../acts/acts.ts";
import * as CiSql from "../ci/ci-sql.ts";
import type * as Ci from "../ci/ci.ts";
import * as RecordEvent from "../events/record.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as Overlaps from "./overlaps.ts";
import * as OverlapsSql from "./overlaps-sql.ts";

const HEADS = "refs/heads/";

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

/** A row's branch name, or null for refs/pull/<n>/head. Pure. */
const branchOf = (ref: string): string | null =>
  ref.startsWith(HEADS) ? ref.slice(HEADS.length) : null;

/** Whether `a` and `b` are one line of work: one's branch is the other's base. Pure. */
function oneLine(a: Overlaps.Row, b: Overlaps.Row): boolean {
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
    const sorted = [...measure.paths].toSorted();
    const unrelated = measure.unrelated === true;
    OverlapsSql.putMeasure(context.sql, {
      ref: own ? HEADS + pull.headRef : "refs/pull/" + String(number) + "/head",
      baseRef: pull.baseRef,
      headOid: head,
      paths: unrelated ? [] : sorted.slice(0, Overlaps.CAP_PATHS),
      wide: unrelated
        ? "unrelated"
        : measure.truncated || sorted.length > Overlaps.CAP_PATHS
          ? "capped"
          : null,
      pull: number,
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

export type { CheckMessage, Tally, Measure };
export { measured, pullClosed, receiveCheck, tallied, outputOf, oneLine };
