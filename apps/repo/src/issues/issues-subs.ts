// Sub-issues, GitHub's: an issue's parent and its ordered sub-issues (issues.parent and
// issues.sub_position, migration 13). Each write is one transaction in this object and leaves it for
// nothing: both ends of the link are this repository's issues.
//
// GitHub's rules, kept: a parent has at most Issues.MAX_SUB_ISSUES sub-issues, and nesting goes
// Issues.MAX_SUB_DEPTH levels deep; an issue has one parent, and taking one that has a parent needs
// `replace_parent`; no loop. A pull request is never a sub-issue, nor a parent.
//
// Who: triage, as for labels and assignees. Each write answers the parent, as GitHub's do.
//
// Across repositories (GitHub allows a sub-issue in another repository of the same owner): each
// repository keeps its own end (migrations/issue-links), and the link is there only while both ends
// agree, which whoever reads it checks at the other end, as the reader. So a write that stops between
// the two ends leaves one end that names nothing, and either end may drop the link alone: dropping its
// own end ends it, and the other end is told (issues/sub-link-drop) and drops its own. Triage on each
// repository writes that repository's end, so a link takes triage on both, and either may undo it.
//
// A chain of parents crosses repositories at most once. That rules out a loop through other
// repositories without walking them, and lets each end judge depth from what it holds: the sub-issue's
// end says how deep it goes below, the parent's end how deep it sits. A later link inside one
// repository is judged on that repository's part of the chain alone.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as Issues from "./issues.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesSql from "./issues-sql.ts";

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

function forbidden(message: string): never {
  throw new HttpError({ status: 403, type: "forbidden", message });
}

/** The issue row of `number`, which must be an issue (a pull request takes no part): 404, or 422. */
function issueRow(
  access: Repo.ContextAccess,
  number: number,
  role: "parent" | "sub-issue",
): IssuesSql.IssueRow {
  const { sql } = access.context;
  const row = IssuesSql.selectRow(sql, number);
  if (row === undefined) {
    const path = IssuesSql.selectFilePath(sql, number);
    if (path !== undefined)
      invalid(
        "#" +
          String(number) +
          " is the issue file " +
          path +
          ", whose parent is in its front matter: it can't be a " +
          role,
      );
    return IssuesOps.notFound("issue " + String(number) + " not found");
  }
  if (row.isPull !== 0)
    invalid(
      "#" + String(number) + " is a pull request, which can't be a " + role,
    );
  return row;
}

/** The link's two timeline events and Repo events: on the parent and on the sub-issue. */
function linked(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  parent: IssuesSql.IssueRow,
  sub: IssuesSql.IssueRow,
  how: "added" | "removed",
  now: number,
): void {
  const { sql } = access.context;
  IssuesOps.happened(
    access,
    acting,
    parent,
    {
      event: how === "added" ? "sub_issue_added" : "sub_issue_removed",
      issue: sub.number,
    },
    how === "added" ? "issues.sub_issue_added" : "issues.sub_issue_removed",
    now,
  );
  IssuesOps.happened(
    access,
    acting,
    sub,
    {
      event: how === "added" ? "parent_issue_added" : "parent_issue_removed",
      issue: parent.number,
    },
    how === "added"
      ? "issues.parent_issue_added"
      : "issues.parent_issue_removed",
    now,
  );
  IssuesSql.touchIssue(sql, parent.number, now);
  IssuesSql.touchIssue(sql, sub.number, now);
}

/** Take `sub` from its parent `from`, closing the gap among the siblings it leaves. */
function unlink(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  from: IssuesSql.IssueRow,
  sub: IssuesSql.IssueRow,
  now: number,
): void {
  const { sql } = access.context;
  IssuesSql.setParent(sql, sub.number, null, null);
  IssuesSql.orderSubKeys(
    sql,
    from.number,
    IssuesSql.selectSubKeys(sql, from.number),
  );
  linked(access, acting, from, sub, "removed", now);
}

/** POST /issues/:n/sub_issues: `sub` made `number`'s last sub-issue. The parent after. */
function addSubIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  add: Issues.SubIssueAdd,
  now: number,
): Issues.Val {
  if (!IssuesOps.atLeast(acting, "triage"))
    forbidden("sub-issues need triage access");
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const parent = issueRow(access, number, "parent");
    const sub = issueRow(access, add.subIssue, "sub-issue");
    if (sub.number === parent.number)
      invalid("an issue can't be its own sub-issue");
    if (sub.parent === parent.number)
      return IssuesOps.mustIssue(access, number);
    if (sub.parent !== null && !add.replaceParent)
      invalid(
        "#" +
          String(sub.number) +
          " already has a parent, #" +
          String(sub.parent) +
          ": set replace_parent to move it",
      );
    const away = IssuesSql.selectParentElsewhere(sql, sub.number);
    if (away !== undefined && !add.replaceParent)
      invalid(
        "#" +
          String(sub.number) +
          " already has a parent in another repository: set replace_parent to move it",
      );
    const siblings = IssuesSql.selectSubKeys(sql, parent.number);
    if (siblings.length >= Issues.MAX_SUB_ISSUES)
      invalid(
        "#" +
          String(parent.number) +
          " has " +
          String(Issues.MAX_SUB_ISSUES) +
          " sub-issues, the most an issue can have",
      );
    // The parent and its parents, up to the deepest level allowed: the sub-issue among them is a loop.
    const above = IssuesSql.selectAncestry(
      sql,
      parent.number,
      Issues.MAX_SUB_DEPTH + 1,
    );
    if (above.includes(sub.number))
      invalid(
        "#" +
          String(sub.number) +
          " is a parent of #" +
          String(parent.number) +
          ", so it can't be its sub-issue",
      );
    const below = IssuesSql.selectSubDepth(
      sql,
      sub.number,
      Issues.MAX_SUB_DEPTH + 1,
    );
    if (above.length + below > Issues.MAX_SUB_DEPTH)
      invalid(
        "sub-issues nest at most " +
          String(Issues.MAX_SUB_DEPTH) +
          " levels deep, and this would make " +
          String(above.length + below),
      );
    if (
      IssuesSql.crossesAbove(sql, parent.number) &&
      IssuesSql.crossesBelow(sql, sub.number)
    )
      invalid(ONE_CROSSING);
    if (sub.parent !== null) {
      const from = IssuesSql.selectRow(sql, sub.parent);
      if (from !== undefined) unlink(access, acting, from, sub, now);
    }
    if (away !== undefined)
      leaveParentElsewhere(access, acting, sub.number, away, now);
    IssuesSql.setParent(sql, sub.number, parent.number, siblings.length + 1);
    linked(access, acting, parent, sub, "added", now);
    return IssuesOps.mustIssue(access, number);
  });
}

/**
 * POST /issues/:n/promote: IssuesOps.promoteItem, and the new issue made the issue's last sub-issue, in
 * one transaction. Where it can't be (the parent has all it may, or is as deep as sub-issues go, or an
 * author without triage promotes their own issue's item), the item is promoted all the same, and the
 * answer says why: the new issue is what was asked for, and the line and its timeline still name both.
 */
function promoteItem(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  promote: Parameters<typeof IssuesOps.promoteItem>[2],
  now: number,
): Issues.Promoted {
  return access.context.storage.transactionSync(() => {
    const made = IssuesOps.promoteItem(access, acting, promote, now);
    const answer = { number: made, path: null, commit: null };
    try {
      addSubIssue(
        access,
        acting,
        promote.number,
        { subIssue: made, replaceParent: false },
        now,
      );
      return { ...answer, parentRefused: null };
    } catch (error) {
      // addSubIssue refuses before it writes anything.
      if (error instanceof HttpError && [403, 422].includes(error.status))
        return { ...answer, parentRefused: error.message };
      throw error;
    }
  });
}

/** DELETE /issues/:n/sub_issue: `sub` no longer `number`'s sub-issue. The parent after. */
function removeSubIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  sub: number,
  now: number,
): Issues.Val {
  if (!IssuesOps.atLeast(acting, "triage"))
    forbidden("sub-issues need triage access");
  const { context } = access;
  return context.storage.transactionSync(() => {
    const parent = issueRow(access, number, "parent");
    const row = issueRow(access, sub, "sub-issue");
    if (row.parent !== parent.number)
      IssuesOps.notFound(
        "#" + String(sub) + " isn't a sub-issue of #" + String(number),
      );
    unlink(access, acting, parent, row, now);
    return IssuesOps.mustIssue(access, number);
  });
}

/**
 * PATCH /issues/:n/sub_issues/priority: `sub` moved just after `after`, or just before `before`, among
 * `number`'s sub-issues. The parent after. No timeline event, as on GitHub.
 */
function moveSubIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  move: Issues.SubIssueMove,
  now: number,
): Issues.Val {
  if (!IssuesOps.atLeast(acting, "triage"))
    forbidden("sub-issues need triage access");
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    issueRow(access, number, "parent");
    const order = IssuesSql.selectSubKeys(sql, number);
    const beside = move.after ?? move.before;
    if (beside === undefined) invalid("after_id or before_id is required");
    const at = (k: Issues.SubIssueKey): number =>
      order.findIndex((o) => IssuesSql.sameKey(o, k));
    for (const k of [move.subIssue, beside])
      if (at(k) < 0)
        invalid(
          (k.repoId === null ? "#" + String(k.number) : "that issue") +
            " isn't a sub-issue of #" +
            String(number),
        );
    if (IssuesSql.sameKey(beside, move.subIssue))
      return IssuesOps.mustIssue(access, number);
    const moving = order[at(move.subIssue)];
    if (moving === undefined) return IssuesOps.mustIssue(access, number);
    const rest = order.filter((k) => !IssuesSql.sameKey(k, move.subIssue));
    const to =
      rest.findIndex((k) => IssuesSql.sameKey(k, beside)) +
      (move.after !== undefined ? 1 : 0);
    const want = [...rest.slice(0, to), moving, ...rest.slice(to)];
    if (
      want.every(
        (k, i) => order[i] !== undefined && IssuesSql.sameKey(k, order[i]),
      )
    )
      return IssuesOps.mustIssue(access, number);
    IssuesSql.orderSubKeys(sql, number, want);
    IssuesSql.touchIssue(sql, number, now);
    return IssuesOps.mustIssue(access, number);
  });
}

// ---- across repositories ----

const ONE_CROSSING =
  "a chain of sub-issues may cross into another repository once: this would make it cross twice";

/** issues/sub-link-drop: the other end of a link this repository dropped, told to drop its own. */
interface SubLinkDropMessage {
  readonly type: "issues/sub-link-drop";
  /** The other end's repository and issue. */
  readonly to: Issues.Elsewhere;
  /** Which end the other one is: "parent" drops its listing of ours, "sub" its naming of ours. */
  readonly end: "parent" | "sub";
  /** Our issue, as the other end names it. */
  readonly from: Issues.Elsewhere;
}

/** Tell the other end, after this transaction, that the link is gone here. */
function tellDropped(
  access: Repo.ContextAccess,
  to: Issues.Elsewhere,
  end: "parent" | "sub",
  number: number,
  now: number,
): void {
  const message: SubLinkDropMessage = {
    type: "issues/sub-link-drop",
    to,
    end,
    from: { repoId: access.context.entity.repoId, number },
  };
  QueueSql.enqueue(access.context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/**
 * The timeline's and the Repo's event for this end of a link across repositories, on issue `number`:
 * `role` is what it is in the link (its parent elsewhere: parent_issue_*; a sub-issue elsewhere:
 * sub_issue_*), the other issue by number and repository only, which a reader sees named only where
 * they can open it (access-set). `acting` null: told by the other end.
 */
function recordedElsewhere(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  role: "parent" | "sub",
  other: Issues.Elsewhere,
  how: "added" | "removed",
  now: number,
): void {
  const row = IssuesSql.selectRow(access.context.sql, number);
  if (row === undefined) return;
  const event =
    role === "sub"
      ? how === "added"
        ? "parent_issue_added"
        : "parent_issue_removed"
      : how === "added"
        ? "sub_issue_added"
        : "sub_issue_removed";
  IssuesOps.happened(
    access,
    acting,
    row,
    { event, issue: other.number, repoId: other.repoId },
    `issues.${event}`,
    now,
  );
}

/** `number`'s end of its link to `parent` elsewhere, dropped, and the parent's end told. */
function leaveParentElsewhere(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  parent: Issues.Elsewhere,
  now: number,
): void {
  IssuesSql.setParentElsewhere(access.context.sql, number, null, now);
  IssuesSql.touchIssue(access.context.sql, number, now);
  recordedElsewhere(access, acting, number, "sub", parent, "removed", now);
  tellDropped(access, parent, "parent", number, now);
}

/** The issue row of `number` at an end of a link across repositories: an issue, or 404 (a file too). */
function endRow(
  access: Repo.ContextAccess,
  number: number,
  role: "parent" | "sub-issue",
): IssuesSql.IssueRow {
  const row = IssuesSql.selectRow(access.context.sql, number);
  if (row === undefined)
    return IssuesOps.notFound("issue " + String(number) + " not found");
  if (row.isPull !== 0)
    invalid(
      "#" + String(number) + " is a pull request, which can't be a " + role,
    );
  return row;
}

/**
 * PUT /issues/:n/parent-elsewhere, the sub-issue's end: `take.parent`, in another repository, taken as
 * `number`'s parent. It refuses a pull request, a parent it has unless `replaceParent` (and leaves that
 * one), and a sub-issue elsewhere anywhere below it (ONE_CROSSING). How many levels hang from it,
 * itself included, for the parent's end.
 */
function takeParentElsewhere(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  take: Issues.ParentElsewhereTake,
  now: number,
): { readonly below: number } {
  if (!IssuesOps.atLeast(acting, "triage"))
    forbidden("sub-issues need triage access");
  const { context } = access;
  const { sql } = context;
  if (take.parent.repoId === context.entity.repoId)
    invalid("that parent is in this repository");
  return context.storage.transactionSync(() => {
    const sub = endRow(access, number, "sub-issue");
    const away = IssuesSql.selectParentElsewhere(sql, number);
    const same =
      away !== undefined &&
      away.repoId === take.parent.repoId &&
      away.number === take.parent.number;
    if (!same && (sub.parent !== null || away !== undefined)) {
      if (!take.replaceParent)
        invalid(
          "#" +
            String(number) +
            " already has a parent" +
            (sub.parent !== null
              ? ", #" + String(sub.parent)
              : " in another repository") +
            ": set replace_parent to move it",
        );
    }
    const below = IssuesSql.selectBelow(sql, number);
    if (below === undefined)
      invalid(
        "more than " +
          String(Issues.MAX_LOOP_WALK) +
          " issues hang from #" +
          String(number) +
          ", the most githost links across repositories",
      );
    if (below.crosses) invalid(ONE_CROSSING);
    if (!same) {
      if (sub.parent !== null) {
        const from = IssuesSql.selectRow(sql, sub.parent);
        if (from !== undefined) unlink(access, acting, from, sub, now);
      }
      if (away !== undefined) {
        recordedElsewhere(access, acting, number, "sub", away, "removed", now);
        tellDropped(access, away, "parent", number, now);
      }
      IssuesSql.setParentElsewhere(sql, number, take.parent, now);
      IssuesSql.touchIssue(sql, number, now);
      recordedElsewhere(
        access,
        acting,
        number,
        "sub",
        take.parent,
        "added",
        now,
      );
    }
    return { below: below.depth };
  });
}

/**
 * DELETE /issues/:n/parent-elsewhere, the sub-issue's end: its link to `parent` dropped, if it names
 * that one. On a caller's seal (triage), the parent's end is told; from that end itself
 * (S(repo, sub-issue-link)), it already knows.
 */
function dropParentElsewhere(
  access: Repo.ContextAccess,
  acting: Issues.Acting | "told",
  number: number,
  parent: Issues.Elsewhere,
  now: number,
): void {
  if (acting !== "told" && !IssuesOps.atLeast(acting, "triage"))
    forbidden("sub-issues need triage access");
  const { context } = access;
  context.storage.transactionSync(() => {
    const away = IssuesSql.selectParentElsewhere(context.sql, number);
    if (
      away === undefined ||
      away.repoId !== parent.repoId ||
      away.number !== parent.number
    )
      return;
    IssuesSql.setParentElsewhere(context.sql, number, null, now);
    IssuesSql.touchIssue(context.sql, number, now);
    recordedElsewhere(
      access,
      acting === "told" ? null : acting,
      number,
      "sub",
      parent,
      "removed",
      now,
    );
    if (acting !== "told") tellDropped(access, parent, "parent", number, now);
  });
}

/**
 * POST /issues/:n/sub-issues-elsewhere, the parent's end: `add.sub`, in another repository, made
 * `number`'s last sub-issue, once its own end has taken this parent. It refuses a pull request, a
 * parent with all the sub-issues it may have, a chain above that already crosses (ONE_CROSSING), and
 * `add.below` levels that would nest too deep. The parent after.
 */
function addSubIssueElsewhere(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  add: Issues.SubIssueElsewhereAdd,
  now: number,
): Issues.Val {
  if (!IssuesOps.atLeast(acting, "triage"))
    forbidden("sub-issues need triage access");
  const { context } = access;
  const { sql } = context;
  if (add.sub.repoId === context.entity.repoId)
    invalid("that sub-issue is in this repository");
  return context.storage.transactionSync(() => {
    endRow(access, number, "parent");
    if (IssuesSql.hasSubElsewhere(sql, number, add.sub))
      return IssuesOps.mustIssue(access, number);
    const siblings = IssuesSql.selectSubKeys(sql, number);
    if (siblings.length >= Issues.MAX_SUB_ISSUES)
      invalid(
        "#" +
          String(number) +
          " has " +
          String(Issues.MAX_SUB_ISSUES) +
          " sub-issues, the most an issue can have",
      );
    if (IssuesSql.crossesAbove(sql, number)) invalid(ONE_CROSSING);
    const above = IssuesSql.selectAncestry(
      sql,
      number,
      Issues.MAX_SUB_DEPTH + 1,
    ).length;
    if (above + add.below > Issues.MAX_SUB_DEPTH)
      invalid(
        "sub-issues nest at most " +
          String(Issues.MAX_SUB_DEPTH) +
          " levels deep, and this would make " +
          String(above + add.below),
      );
    IssuesSql.insertSubElsewhere(
      sql,
      number,
      add.sub,
      siblings.length + 1,
      now,
    );
    IssuesSql.touchIssue(sql, number, now);
    recordedElsewhere(access, acting, number, "parent", add.sub, "added", now);
    return IssuesOps.mustIssue(access, number);
  });
}

/**
 * DELETE /issues/:n/sub-issues-elsewhere, the parent's end: `sub` no longer `number`'s sub-issue. On a
 * caller's seal (triage) it's 404 when it isn't one, the sub-issue's end is told, and the parent is the
 * answer; from that end itself (S(repo, sub-issue-link)), nothing.
 */
function removeSubIssueElsewhere(
  access: Repo.ContextAccess,
  acting: Issues.Acting | "told",
  number: number,
  sub: Issues.Elsewhere,
  now: number,
): Issues.Val | undefined {
  if (acting !== "told" && !IssuesOps.atLeast(acting, "triage"))
    forbidden("sub-issues need triage access");
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync(() => {
    if (!IssuesSql.deleteSubElsewhere(sql, number, sub)) {
      if (acting === "told") return undefined;
      return IssuesOps.notFound(
        "that issue isn't a sub-issue of #" + String(number),
      );
    }
    IssuesSql.orderSubKeys(sql, number, IssuesSql.selectSubKeys(sql, number));
    IssuesSql.touchIssue(sql, number, now);
    recordedElsewhere(
      access,
      acting === "told" ? null : acting,
      number,
      "parent",
      sub,
      "removed",
      now,
    );
    if (acting === "told") return undefined;
    tellDropped(access, sub, "sub", number, now);
    return IssuesOps.mustIssue(access, number);
  });
}

/** issues/sub-link-drop: one call to the other end; "gone" (no such repository or issue) is the end. */
async function subLinkDropStep(
  context: Repo.Context,
  message: SubLinkDropMessage,
): Promise<void> {
  await context.ports.crossRefs.dropSubLink(
    message.to,
    message.end,
    message.from,
  );
}

const subLinkPolicies: Queue.Policies<SubLinkDropMessage> = {
  "issues/sub-link-drop": {
    kind: "may-be-dropped",
    why: "The other end of a sub-issue link dropped here, told to drop its own, idempotently. Lost, that end keeps a half that names nothing: no reader shows a link its two ends don't agree on, and a sub-issue's stale parent gives way to replace_parent.",
    cost: 1,
    // One call out; nothing here is read or written.
    rows: { read: 0, written: 0 },
  },
};

export type { SubLinkDropMessage };
export {
  addSubIssue,
  promoteItem,
  removeSubIssue,
  moveSubIssue,
  takeParentElsewhere,
  dropParentElsewhere,
  addSubIssueElsewhere,
  removeSubIssueElsewhere,
  subLinkDropStep,
  subLinkPolicies,
};
