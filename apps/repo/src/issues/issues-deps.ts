// Issue dependencies, GitHub's: an issue is blocked by others and blocks others (issue_dependencies).
// Each write is one transaction in this object and leaves it for nothing: both ends of the link are
// this repository's issues. A link to another repository's issue isn't kept yet.
//
// The rules: an issue has at most Issues.MAX_DEPENDENCIES each way, never itself, and a pull request
// takes no part. Closing a blocker unblocks what it blocks (issues-sql.ts update keeps the counts);
// the link stays, as on GitHub. A link that would make a loop is refused, saying which issues: a loop
// is never useful, it leaves every issue in it blocked for good, and whoever links issues one at a
// time can't see it. GitHub documents nothing either way. The check follows at most
// Issues.MAX_LOOP_WALK issues, so its rows can't grow with the repository.
//
// Who: triage, as for sub-issues. Each write answers the blocked issue, as GitHub's do.
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "../repo/repo.ts";
import * as Issues from "./issues.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesSql from "./issues-sql.ts";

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

/** The issue row of `number`, which must be an issue kept here: 404, or 422. */
function issueRow(
  access: Repo.ContextAccess,
  number: number,
): IssuesSql.IssueRow {
  const { sql } = access.context;
  const named = "#" + String(number);
  const row = IssuesSql.selectRow(sql, number);
  if (row === undefined) {
    const path = IssuesSql.selectFilePath(sql, number);
    if (path !== undefined)
      invalid(
        named + " is the issue file " + path + ", which has no dependencies",
      );
    return IssuesOps.notFound("issue " + String(number) + " not found");
  }
  if (row.isPull !== 0)
    invalid(named + " is a pull request, which has no dependencies");
  return row;
}

/** The link's two timeline events and Repo events: on the blocked issue and on the blocking one. */
function linked(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  blocked: IssuesSql.IssueRow,
  blocking: IssuesSql.IssueRow,
  how: "added" | "removed",
  now: number,
): void {
  const { sql } = access.context;
  IssuesOps.happened(
    access,
    acting,
    blocked,
    {
      event: how === "added" ? "blocked_by_added" : "blocked_by_removed",
      issue: blocking.number,
    },
    how === "added" ? "issues.blocked_by_added" : "issues.blocked_by_removed",
    now,
  );
  IssuesOps.happened(
    access,
    acting,
    blocking,
    {
      event: how === "added" ? "blocking_added" : "blocking_removed",
      issue: blocked.number,
    },
    how === "added" ? "issues.blocking_added" : "issues.blocking_removed",
    now,
  );
  IssuesSql.touchIssue(sql, blocked.number, now);
  IssuesSql.touchIssue(sql, blocking.number, now);
}

/** Link `by` to the blocked issue; nothing when it already blocks it. */
function link(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  by: number,
  now: number,
): void {
  const { sql } = access.context;
  // Read each time: the link before this one moved its counts.
  const blocked = issueRow(access, number);
  const blocking = issueRow(access, by);
  if (blocked.number === blocking.number)
    invalid("an issue can't block itself");
  if (IssuesSql.hasDependency(sql, number, by)) return;
  const most = String(Issues.MAX_DEPENDENCIES);
  if (blocked.blockedByTotal >= Issues.MAX_DEPENDENCIES)
    invalid(
      "#" +
        String(number) +
        " is blocked by " +
        most +
        " issues, the most one can be",
    );
  if (blocking.blockingTotal >= Issues.MAX_DEPENDENCIES)
    invalid("#" + String(by) + " blocks " + most + " issues, the most one can");
  if (IssuesSql.hasDependency(sql, by, number))
    invalid(
      "#" +
        String(number) +
        " already blocks #" +
        String(by) +
        ", so #" +
        String(by) +
        " can't block it: that would be a loop",
    );
  const walk = Issues.MAX_LOOP_WALK;
  if (IssuesSql.blocksThrough(sql, number, by, walk) === "yes")
    invalid(
      "#" +
        String(number) +
        " already blocks #" +
        String(by) +
        " through other issues, so #" +
        String(by) +
        " can't block it: that would be a loop",
    );
  IssuesSql.insertDependency(sql, number, by, now);
  linked(access, acting, blocked, blocking, "added", now);
}

/** Take `by` off the blocked issue: 404 when it doesn't block it. */
function unlink(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  by: number,
  now: number,
): void {
  const { sql } = access.context;
  const blocked = issueRow(access, number);
  const blocking = issueRow(access, by);
  if (!IssuesSql.hasDependency(sql, number, by))
    IssuesOps.notFound("#" + String(by) + " doesn't block #" + String(number));
  IssuesSql.deleteDependency(sql, number, by);
  linked(access, acting, blocked, blocking, "removed", now);
}

/**
 * What blocks `number`, changed: those in `remove` taken off, then those in `add` put on, all or
 * none. The issue after. GitHub's POST and DELETE change one; PUT, githost's own, changes several in
 * one call, for the pages and MCP.
 */
function changeBlockedBy(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  change: Issues.BlockedByChange,
  now: number,
): Issues.Val {
  mayChange(acting);
  return access.context.storage.transactionSync(() => {
    issueRow(access, number);
    for (const by of change.remove) unlink(access, acting, number, by, now);
    for (const by of change.add) link(access, acting, number, by, now);
    return IssuesOps.mustIssue(access, number);
  });
}

export { changeBlockedBy };
