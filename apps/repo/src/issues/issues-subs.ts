// Sub-issues, GitHub's: an issue's parent and its ordered sub-issues (issues.parent and
// issues.sub_position, migration 13). Each write is one transaction in this object and leaves it for
// nothing: both ends of the link are this repository's issues.
//
// GitHub's rules, kept: a parent has at most Issues.MAX_SUB_ISSUES sub-issues, and nesting goes
// Issues.MAX_SUB_DEPTH levels deep; an issue has one parent, and taking one that has a parent needs
// `replace_parent`; no loop. A pull request is never a sub-issue, nor a parent. A sub-issue in
// another repository (GitHub allows one of the same owner) isn't kept here: an issue's `id` is its
// number, which names an issue only within its repository.
//
// Who: triage, as for labels and assignees. Each write answers the parent, as GitHub's do.
import { HttpError } from "@githost/lib/http-error";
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
  IssuesSql.orderSubIssues(
    sql,
    from.number,
    IssuesSql.selectSubIssueNumbers(sql, from.number),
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
    const siblings = IssuesSql.selectSubIssueNumbers(sql, parent.number);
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
    if (sub.parent !== null) {
      const from = IssuesSql.selectRow(sql, sub.parent);
      if (from !== undefined) unlink(access, acting, from, sub, now);
    }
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
    const order = IssuesSql.selectSubIssueNumbers(sql, number);
    const beside = move.after ?? move.before;
    if (beside === undefined) invalid("after_id or before_id is required");
    for (const n of [move.subIssue, beside])
      if (!order.includes(n))
        invalid("#" + String(n) + " isn't a sub-issue of #" + String(number));
    if (beside === move.subIssue) return IssuesOps.mustIssue(access, number);
    const rest = order.filter((n) => n !== move.subIssue);
    const at = rest.indexOf(beside) + (move.after !== undefined ? 1 : 0);
    const want = [...rest.slice(0, at), move.subIssue, ...rest.slice(at)];
    if (want.every((n, i) => n === order[i]))
      return IssuesOps.mustIssue(access, number);
    IssuesSql.orderSubIssues(sql, number, want);
    IssuesSql.touchIssue(sql, number, now);
    return IssuesOps.mustIssue(access, number);
  });
}

export { addSubIssue, promoteItem, removeSubIssue, moveSubIssue };
