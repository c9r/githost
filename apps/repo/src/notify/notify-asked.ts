// The words that ask someone for something, as their Inbox keeps them while the ask stands (asks.ts):
// the opening of the comment that mentions them, or of the description of what they're asked to review
// or take on, with the issue it's for. It's a copy, so it follows the original: an edit sends the new
// opening, and a deletion sends none. Reads are the transaction's own DO SQL.
import type { SqlStorage } from "@cloudflare/workers-types";
import { excerptOf } from "../events/excerpt.ts";
import type * as Events from "../events/events.ts";
import * as Words from "../events/words.ts";
import type * as Inbox from "../inbox/inbox.ts";
import { closingReferences } from "../issues/closing-refs.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";

/** The text an ask is in when it's the subject's description. */
const BODY = "body";

/** People one edit tells that their ask's words changed, at most: past it a copy stays as it was. */
const EDIT_TOLD = 200;

/** A comment's or review's own name, as its facet carries it after `wrote:`. */
function textOf(event: Events.Val): string | undefined {
  switch (event.subject.kind) {
    case "issue-comment":
      return "comment:" + event.subject.id;
    case "review-comment":
      return "review_comment:" + event.subject.id;
    case "review":
      return "review:" + event.subject.id;
    default:
      return undefined;
  }
}

/** The issue here that a pull request closes, the first it names; null with none. */
function issueFor(row: IssuesSql.IssueRow): number | null {
  if (row.isPull === 0) return null;
  return (
    closingReferences(row.body).find(
      (r) => r.repo === null && r.number !== row.number,
    )?.number ?? null
  );
}

/**
 * What `event` asks of an account told by `reason`: `named` when the event names it (a review or an
 * assignment). Null when it asks nothing. One told through their team gets no words: an edit tells
 * those `askedOn` names, which no team's members are, and a copy that can't follow isn't kept.
 */
function asked(
  sql: SqlStorage,
  event: Events.Val,
  row: IssuesSql.IssueRow,
  reason: Inbox.Reason,
  named: boolean,
  /** Told as a member of the team the event asks. */
  byTeam: boolean,
): Inbox.Asked | null {
  const mentioned = reason === "mention" || reason === "team_mention";
  if (!named && !byTeam && !mentioned) return null;
  const by = event.actor?.accountId ?? null;
  if (byTeam || (!named && reason === "team_mention"))
    return {
      from: "",
      by,
      words: "",
      more: false,
      issue: issueFor(row),
      edited: false,
    };
  const from = mentioned ? textOf(event) : undefined;
  const words =
    from === undefined
      ? excerptOf(row.body)
      : Words.written(sql, event)?.excerpt;
  return {
    from: from ?? BODY,
    by,
    words: words?.text ?? "",
    more: words?.truncated ?? false,
    issue: issueFor(row),
    edited: false,
  };
}

/** The words `event` changed, as they stand now ("" once deleted); null when it changed none. */
function edited(
  sql: SqlStorage,
  event: Events.Val,
  row: IssuesSql.IssueRow,
): Inbox.Asked | null {
  const from = textOf(event);
  const body =
    from === undefined &&
    (event.type === "issues.edited" || event.type === "pulls.edited") &&
    Words.replacedBody(sql, event) !== undefined;
  if (!body && (from === undefined || Words.wrote(event) !== "changed"))
    return null;
  const words = body ? excerptOf(row.body) : Words.written(sql, event)?.excerpt;
  return {
    from: from ?? BODY,
    by: null,
    words: words?.text ?? "",
    more: words?.truncated ?? false,
    issue: issueFor(row),
    edited: true,
  };
}

/** Everyone an item may have asked: whoever it mentions, its assignees and its requested reviewers. */
function askedOn(
  sql: SqlStorage,
  row: IssuesSql.IssueRow,
): ReadonlySet<number> {
  return new Set([
    ...IssuesSql.selectAssignees(sql, row.number),
    ...(row.isPull === 0
      ? []
      : PullsSql.selectReviewers(sql, row.number).accounts),
    ...IssuesSql.selectMentioned(sql, row.number, EDIT_TOLD),
  ]);
}

export { asked, askedOn, edited };
