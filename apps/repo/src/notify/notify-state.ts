// What an issue or pull request event changes of its subject's state, as facets for the Inbox's slots
// (slots-ops.ts): each with its value before the event and after it. An agent acts on the line the
// slot makes of them ("assigned to you, 2 comments"), and a change undone before the slot settles
// nets to nothing. The subject's facets go to everyone told; an assignment or a review request is
// its own account's alone, so nobody else hears of it. An event with no facets of its own is news by
// itself, under its reason. Reads are the transaction's own DO SQL, bounded by the item.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Events from "../events/events.ts";
import * as Words from "../events/words.ts";
import type * as Inbox from "../inbox/inbox.ts";
import { facetsOf, type Facets } from "../inbox/inbox-json.ts";
import type * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";

interface NotifyChange {
  readonly now: Facets;
  readonly was: Facets;
}

/** Nothing of the subject's changed: whoever is told hears only of a facet of their own. */
const UNCHANGED: NotifyChange = { now: {}, was: {} };

const facet = (name: string, was: string, now: string): NotifyChange => ({
  now: { [name]: now },
  was: { [name]: was },
});

/** A yes or no of an account's own: assigned, asked, at the top. */
const flag = (name: string, was: boolean, now: boolean): NotifyChange =>
  facet(name, was ? "1" : "0", now ? "1" : "0");

const both = (a: NotifyChange, b: NotifyChange): NotifyChange => ({
  now: { ...a.now, ...b.now },
  was: { ...a.was, ...b.was },
});

/** A text edited, by its digest. */
const textFacet = (name: string, was: string, now: string): NotifyChange =>
  facet(name, digest(was), digest(now));

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** A text as a facet's value: compared, never shown, so a short hash stands for it. */
function digest(text: string): string {
  let h = FNV_OFFSET;
  for (let i = 0; i < text.length; i++)
    h = Math.imul(h ^ text.charCodeAt(i), FNV_PRIME) >>> 0;
  return h.toString(16).padStart(8, "0") + "." + String(text.length);
}

/** An edit's earlier title (`changes: {title?: {from}}`), when it changed. */
function titleBefore(event: Events.Val): string | undefined {
  const changes: unknown = event.payload.changes;
  if (typeof changes !== "object" || changes === null) return undefined;
  const change: unknown = Reflect.get(changes, "title");
  if (typeof change !== "object" || change === null) return undefined;
  const from: unknown = Reflect.get(change, "from");
  return typeof from === "string" ? from : undefined;
}

/** The conversation's comments and the lines': a comment is a comment to whoever is told. */
function commentsOf(sql: SqlStorage, row: IssuesSql.IssueRow): number {
  return (
    row.comments +
    (row.isPull === 0 ? 0 : PullsSql.countReviewComments(sql, row.number))
  );
}

/**
 * What `event` changed of its subject for everyone told; null when it's news by itself. `row` is
 * the item as it is now: as the event left it when the event is recorded, and later than that for a
 * late page of a team's mention (notify-actor.ts), which counts as news by itself.
 */
function subjectChange(
  sql: SqlStorage,
  event: Events.Val,
  row: IssuesSql.IssueRow,
): NotifyChange | null {
  const p = event.payload;
  switch (event.type) {
    case "issues.comment_created":
    case "pulls.review_comment_created": {
      const n = commentsOf(sql, row);
      return facet("comments", String(n - 1), String(n));
    }
    // Named from another issue: the line quotes the sentence (slots-ops.ts "referenced").
    case "issues.cross_referenced": {
      const ref: Inbox.Referenced =
        p.from === "here" || p.from === "public"
          ? {
              from: p.from,
              number: typeof p.sourceNumber === "number" ? p.sourceNumber : 0,
              title: typeof p.sourceTitle === "string" ? p.sourceTitle : "",
              words: typeof p.sentence === "string" ? p.sentence : "",
            }
          : { from: "private" };
      return facet("referenced", "", JSON.stringify(ref));
    }
    case "issues.comment_deleted":
    case "pulls.review_comment_deleted": {
      const n = commentsOf(sql, row);
      return facet("comments", String(n + 1), String(n));
    }
    case "issues.assigned":
    case "issues.unassigned":
    case "pulls.assigned":
    case "pulls.unassigned":
    case "pulls.review_requested":
    case "pulls.review_request_removed":
      return UNCHANGED;
    case "issues.edited":
    case "pulls.edited": {
      const title = titleBefore(event);
      const body = Words.replacedBody(sql, event);
      return {
        now: {
          ...(title === undefined ? {} : { title: digest(row.title) }),
          ...(body === undefined ? {} : { body: digest(row.body) }),
        },
        was: {
          ...(title === undefined ? {} : { title: digest(title) }),
          ...(body === undefined ? {} : { body: digest(body) }),
        },
      };
    }
    case "issues.closed":
    case "pulls.closed":
      return facet("state", "open", "closed");
    case "issues.reopened":
    case "pulls.reopened":
      return facet("state", "closed", "open");
    // A merge closes first, in the same transaction: the one facet, so the line says only "merged".
    case "pulls.merged":
      return facet("state", "closed", "merged");
    case "pulls.ready_for_review":
      return facet("draft", "1", "0");
    case "pulls.converted_to_draft":
      return facet("draft", "0", "1");
    case "pulls.synchronized":
      return typeof p.before === "string" && typeof p.after === "string"
        ? facet("head", p.before, p.after)
        : null;
    case "pulls.review_submitted": {
      // A facet a verdict, so one person's approval never hides another's request for changes.
      const id = event.subject.id;
      if (p.state === "APPROVED") return facet("approved", "", id);
      if (p.state === "CHANGES_REQUESTED") return facet("changes", "", id);
      // A review of only line comments says nothing they don't.
      return Words.written(sql, event)?.excerpt.text === ""
        ? UNCHANGED
        : facet("reviewed", "", id);
    }
    case "merge.auto_merge_disabled":
      return facet("merge_off:auto_merge", "", stoppedBy(p.stopped));
    case "merge_queue.removed":
      return facet("merge_off:queue", "", stoppedBy(p.stopped));
    default:
      return null;
  }
}

/** Who stopped the agent whose merge this put down (`stopped: {by}`), as the event carries it. */
function stoppedBy(v: unknown): string {
  const by: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "by") : undefined;
  return typeof by === "string" ? by : "";
}

/** A change as an event's payload carries it. */
const payloadOf = (c: NotifyChange): Events.Json => ({
  now: { ...c.now },
  was: { ...c.was },
});

function changeIn(v: unknown): NotifyChange {
  if (typeof v !== "object" || v === null) return UNCHANGED;
  const now = facetsOf(Reflect.get(v, "now"));
  const was = facetsOf(Reflect.get(v, "was"));
  return now === undefined || was === undefined ? UNCHANGED : { now, was };
}

/** A record file's event (record-ops.ts): what it changed for everyone told, and one account's own. */
function fileChange(
  event: Events.Val,
  accountId: number,
): { readonly subject: NotifyChange | null; readonly own: NotifyChange } {
  const { change, own } = event.payload;
  return {
    subject: change === undefined ? null : changeIn(change),
    own:
      typeof own === "object" && own !== null
        ? changeIn(Reflect.get(own, String(accountId)))
        : UNCHANGED,
  };
}

/** What the account an event names hears of its own: assigned or not, asked to review or not. */
function namedChange(type: Events.Type): NotifyChange {
  switch (type) {
    case "issues.assigned":
    case "pulls.assigned":
      return facet("assigned", "0", "1");
    case "issues.unassigned":
    case "pulls.unassigned":
      return facet("assigned", "1", "0");
    case "pulls.review_requested":
      return facet("review", "0", "1");
    case "pulls.review_request_removed":
      return facet("review", "1", "0");
    default:
      return UNCHANGED;
  }
}

/**
 * One recipient's slot state: the subject's change and their own, versioned by the event's place in
 * the repository's log, and a mention as a facet of its own, so it's said beside what else changed.
 */
function stateFor(
  event: Events.Val,
  id: string,
  subject: NotifyChange | null,
  own: NotifyChange,
  reason: Inbox.Reason | null,
): Inbox.SlotState {
  const mention: NotifyChange =
    reason === "mention" || reason === "team_mention"
      ? facet("mention", "", id)
      : UNCHANGED;
  const now = { ...subject?.now, ...own.now, ...mention.now };
  const was = { ...subject?.was, ...own.was, ...mention.was };
  return subject === null && Object.keys(now).length === 0
    ? { v: event.seq, ...facet("event", "", id) }
    : { v: event.seq, now, was };
}

export type { NotifyChange as Change };
export {
  UNCHANGED,
  both,
  facet,
  fileChange,
  flag,
  namedChange,
  payloadOf,
  stateFor,
  subjectChange,
  textFacet,
};
