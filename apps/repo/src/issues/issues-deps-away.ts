// Dependencies with an issue in another repository (GitHub's issue dependencies; githost/githost#187).
// Each repository keeps its own end (migrations/issue-links/0002), as for sub-issues (issues-subs.ts):
// triage on each writes that repository's end, so a link takes triage on both, and either end may drop
// it alone, the other end told (issues/dep-tell). Unlike a sub-issue's, an end is counted where it's
// kept (blocked_by_open, …): "Blocked" is one fact for every reader, a blocker they can't open
// included, so each end holds whether the other issue is open, and a close or reopen tells every end
// elsewhere (issues/dep-state, then one issues/dep-tell each). Only ids and open or closed cross.
//
// Across owners only where the blocker's repository is public (access-set): its end is marked
// `other_owner`, sends nothing while this repository is private, and is dropped a page at a time once
// it turns private (issues/deps-private). The rules here: at most Issues.MAX_DEPENDENCIES each way,
// never a pull request, and the direct loop refused (the blocker's end knows whether its issue is
// blocked by the one it would block). A longer loop through other repositories isn't walked: it
// would take a call for each repository along it. Each issue in one stays blocked until a link is
// taken off, and nothing else depends on it.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as Issues from "./issues.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesSql from "./issues-sql.ts";

type Side = Issues.DependencySide;

const OTHER_SIDE: Readonly<Record<Side, Side>> = {
  blocked_by: "blocking",
  blocking: "blocked_by",
};

/** How many ends a step of issues/deps-private drops, each told: a fixed number of calls a step. */
const PRIVATE_PAGE = 20;

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

function mayChange(acting: Issues.Acting): void {
  if (!IssuesOps.atLeast(acting, "triage"))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "issue dependencies need triage access",
    });
}

/** The issue row of `number` at an end: an issue kept here, or 404 (a file, a pull request too). */
function endRow(
  access: Repo.ContextAccess,
  number: number,
): IssuesSql.IssueRow {
  const row = IssuesSql.selectRow(access.context.sql, number);
  if (row === undefined || row.isPull !== 0)
    return IssuesOps.notFound("issue " + String(number) + " not found");
  return row;
}

/** issues/dep-tell: one end elsewhere told that ours dropped (`open` absent) or is now open or closed. */
interface DepTellMessage {
  readonly type: "issues/dep-tell";
  /** The other end's issue, and which side it keeps. */
  readonly to: Issues.Elsewhere;
  readonly side: Side;
  /** Our issue, as that end names it. */
  readonly from: Issues.Elsewhere;
  /** Our issue's state, for a close or reopen; absent for a drop. */
  readonly open?: boolean | undefined;
}

/** issues/dep-state: issue `number` closed or reopened; each end elsewhere is told in its own message. */
interface DepStateMessage {
  readonly type: "issues/dep-state";
  readonly number: number;
}

/** issues/deps-private: this repository turned private; drop a page of its ends with other owners. */
interface DepsPrivateMessage {
  readonly type: "issues/deps-private";
}

type DepsAwayMessage = DepTellMessage | DepStateMessage | DepsPrivateMessage;

function enqueue(
  access: Repo.ContextAccess,
  message: DepsAwayMessage,
  now: number,
): void {
  QueueSql.enqueue(access.context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/**
 * The timeline's and the Repo's event for this end, on issue `number`: the other issue by number and
 * repository only, which a reader sees named only where they can open it (access-set). `acting` null:
 * told by the other end, or a private turn.
 */
function recorded(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  side: Side,
  other: Issues.Elsewhere,
  how: "added" | "removed",
  now: number,
): void {
  const row = IssuesSql.selectRow(access.context.sql, number);
  if (row === undefined) return;
  const event =
    side === "blocked_by"
      ? how === "added"
        ? "blocked_by_added"
        : "blocked_by_removed"
      : how === "added"
        ? "blocking_added"
        : "blocking_removed";
  IssuesOps.happened(
    access,
    acting,
    row,
    { event, issue: other.number, repoId: other.repoId },
    `issues.${event}`,
    now,
  );
}

/** Tell the other end of `d` that ours is gone. */
function tellDropped(
  access: Repo.ContextAccess,
  d: IssuesSql.DependencyAway,
  now: number,
): void {
  enqueue(
    access,
    {
      type: "issues/dep-tell",
      to: { repoId: d.repoId, number: d.other },
      side: OTHER_SIDE[d.side],
      from: { repoId: access.context.entity.repoId, number: d.number },
    },
    now,
  );
}

/**
 * PUT /issues/:n/dependencies-elsewhere: this end of a link with an issue elsewhere, kept and counted.
 * The blocker's end (`side` blocking) is written first: it refuses another owner's issue while this
 * repository isn't public, answered as no such issue, and the direct loop. Either end refuses a pull
 * request and a full side. When `told` isn't this issue's state by now, the other end is told it.
 * The issue after. Idempotent.
 */
function addAway(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  add: Issues.DependencyElsewhereAdd,
  now: number,
): Issues.Val {
  mayChange(acting);
  const { context } = access;
  const { sql } = context;
  if (add.other.repoId === context.entity.repoId)
    invalid("that issue is in this repository");
  return context.storage.transactionSync(() => {
    if (
      add.side === "blocking" &&
      add.otherOwner &&
      context.entity.visibility !== "public"
    )
      IssuesOps.notFound("issue " + String(number) + " not found");
    const row = endRow(access, number);
    const open = row.state === "open";
    if (
      IssuesSql.selectDependencyAway(sql, number, add.side, add.other) ===
      undefined
    ) {
      const total =
        add.side === "blocked_by" ? row.blockedByTotal : row.blockingTotal;
      if (total >= Issues.MAX_DEPENDENCIES)
        invalid(
          "#" +
            String(number) +
            (add.side === "blocked_by" ? " is blocked by " : " blocks ") +
            String(Issues.MAX_DEPENDENCIES) +
            " issues, the most there can be",
        );
      if (
        IssuesSql.selectDependencyAway(
          sql,
          number,
          OTHER_SIDE[add.side],
          add.other,
        ) !== undefined
      )
        invalid(
          "#" +
            String(number) +
            (add.side === "blocking"
              ? " is blocked by that issue, so it can't block it"
              : " blocks that issue, so it can't be blocked by it") +
            ": that would be a loop",
        );
      IssuesSql.insertDependencyAway(sql, {
        number,
        side: add.side,
        repoId: add.other.repoId,
        other: add.other.number,
        open: add.open,
        otherOwner: add.otherOwner,
        addedAt: now,
      });
      IssuesSql.touchIssue(sql, number, now);
      recorded(access, acting, number, add.side, add.other, "added", now);
    }
    if (add.told !== undefined && add.told !== open)
      enqueue(
        access,
        {
          type: "issues/dep-tell",
          to: add.other,
          side: OTHER_SIDE[add.side],
          from: { repoId: context.entity.repoId, number },
          open,
        },
        now,
      );
    return IssuesOps.mustIssue(access, number);
  });
}

/**
 * DELETE /issues/:n/dependencies-elsewhere: this end dropped. On a caller's seal (triage) it's 404 when
 * it isn't kept, and the other end is told; told by the other end (S(repo, dependency-link)), quietly:
 * whether it was kept.
 */
function dropAway(
  access: Repo.ContextAccess,
  acting: Issues.Acting | "told",
  number: number,
  side: Side,
  other: Issues.Elsewhere,
  now: number,
): boolean {
  if (acting !== "told") mayChange(acting);
  const { context } = access;
  return context.storage.transactionSync(() => {
    const had = IssuesSql.deleteDependencyAway(
      context.sql,
      number,
      side,
      other,
    );
    if (had === undefined) {
      if (acting === "told") return false;
      return IssuesOps.notFound(
        "that issue isn't linked to #" + String(number),
      );
    }
    IssuesSql.touchIssue(context.sql, number, now);
    recorded(
      access,
      acting === "told" ? null : acting,
      number,
      side,
      other,
      "removed",
      now,
    );
    if (acting !== "told") tellDropped(access, had, now);
    return true;
  });
}

/** Told by the other end that its issue is now open or closed: this end's flag and count follow. */
function toldState(
  access: Repo.ContextAccess,
  number: number,
  side: Side,
  other: Issues.Elsewhere,
  open: boolean,
): boolean {
  const { context } = access;
  return context.storage.transactionSync(() =>
    IssuesSql.setDependencyAwayOpen(context.sql, number, side, other, open),
  );
}

/** At this repository's turning private, inside its write: dropping its ends with other owners is enqueued. */
function turnedPrivate(context: Repo.Context, now: number): void {
  QueueSql.enqueue(
    context.sql,
    { type: "issues/deps-private" } satisfies DepsPrivateMessage,
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * issues/dep-state: one issues/dep-tell for each end of `number` elsewhere (at most
 * MAX_DEPENDENCIES each way), with the issue's state as it is now. An end with another owner's issue
 * hears nothing while this repository is private.
 */
function stateStep(access: Repo.ContextAccess, message: DepStateMessage): void {
  const { context } = access;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const row = IssuesSql.selectRow(context.sql, message.number);
    if (row === undefined) return;
    const hidden = context.entity.visibility !== "public";
    for (const d of IssuesSql.selectDependenciesAway(
      context.sql,
      message.number,
    )) {
      if (d.otherOwner && hidden) continue;
      enqueue(
        access,
        {
          type: "issues/dep-tell",
          to: { repoId: d.repoId, number: d.other },
          side: OTHER_SIDE[d.side],
          from: { repoId: context.entity.repoId, number: d.number },
          open: row.state === "open",
        },
        now,
      );
    }
  });
}

/**
 * issues/deps-private: while this repository isn't public, PRIVATE_PAGE of its ends with other owners'
 * issues dropped, each told, and the next page enqueued while there are more. Made public again
 * before it's done, it stops: what's left keeps going.
 */
function privateStep(access: Repo.ContextAccess): void {
  const { context } = access;
  const now = Date.now();
  context.storage.transactionSync(() => {
    if (context.entity.visibility === "public") return;
    const page = IssuesSql.selectOtherOwnersAway(context.sql, PRIVATE_PAGE + 1);
    for (const d of page.slice(0, PRIVATE_PAGE)) {
      IssuesSql.deleteDependencyAway(context.sql, d.number, d.side, {
        repoId: d.repoId,
        number: d.other,
      });
      IssuesSql.touchIssue(context.sql, d.number, now);
      recorded(
        access,
        null,
        d.number,
        d.side,
        { repoId: d.repoId, number: d.other },
        "removed",
        now,
      );
      tellDropped(access, d, now);
    }
    if (page.length > PRIVATE_PAGE)
      enqueue(access, { type: "issues/deps-private" }, now);
  });
}

/** issues/dep-tell: one call to the other end; "gone" (no such repository or issue) is the end. */
async function tellStep(
  context: Repo.Context,
  message: DepTellMessage,
): Promise<void> {
  await context.ports.crossRefs.depLink(message.to, {
    side: message.side,
    from: message.from,
    open: message.open,
  });
}

const depsAwayPolicies: Queue.Policies<DepsAwayMessage> = {
  "issues/dep-tell": {
    kind: "must-not-be-lost",
    why: "The other end of a dependency told that ours dropped, or that our issue closed or reopened, idempotently. Lost, its issue would go on reading Blocked, or not, wrongly, until the link changes again.",
    cost: 1,
    // One call out; nothing here is read or written.
    rows: { read: 0, written: 0 },
  },
  "issues/dep-state": {
    kind: "must-not-be-lost",
    why: "An issue closed or reopened, fanned out to its ends elsewhere, one issues/dep-tell each (at most MAX_DEPENDENCIES each way). Lost, those issues' Blocked wouldn't follow it.",
    cost: 0,
    // One message enqueued for each end elsewhere, both ways: measured 152 and 100 for 50.
    rows: { read: 400, written: 220 },
  },
  "issues/deps-private": {
    kind: "must-not-be-lost",
    why: "A repository turned private dropping its dependencies with other owners' issues, a page a step (access-set: they'd broadcast its issues' state). Its close and reopen send nothing to them meanwhile.",
    cost: 0,
    // PRIVATE_PAGE ends dropped, each counted, recorded and told: measured 764 and 363.
    rows: { read: 1000, written: 500 },
  },
};

export type {
  DepsAwayMessage,
  DepTellMessage,
  DepStateMessage,
  DepsPrivateMessage,
};
export {
  addAway,
  dropAway,
  toldState,
  turnedPrivate,
  stateStep,
  privateStep,
  tellStep,
  depsAwayPolicies,
  PRIVATE_PAGE,
};
