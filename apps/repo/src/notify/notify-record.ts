// The notify recorder (program notebooks/notify-at-ingest.md): run by collab's one Record.event in
// the transaction that appended the event. It reads the item, its assignees and its requested
// reviewers from DO SQL, computes the recipients, and puts one notification per recipient on the
// outbox, with the actor's own look beside them. It makes no call. Its writes are bounded by the
// item's caps: the author, MAX_ASSIGNEES assignees, one named account and the mentions one text
// resolved (MAX_LOOKUP at most), so no event needs a page.
import * as ActorRef from "../inbox/actor-ref.ts";
import type * as Events from "../events/events.ts";
import type * as Inbox from "../inbox/inbox.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as Notify from "./notify.ts";
import * as NotifyRecipients from "./notify-recipients.ts";
import * as NotifyState from "./notify-state.ts";

/** The item an event is about: an issue's or pull request's number, from its subject or payload. */
function itemNumber(event: Events.Val): number | null {
  const s = event.subject;
  if (s.kind === "issue" || s.kind === "pull") return Number(s.id);
  const p = event.payload;
  const n =
    s.kind === "issue-comment"
      ? p.issue
      : s.kind === "review" || s.kind === "review-comment"
        ? p.pull
        : undefined;
  return typeof n === "number" ? n : null;
}

/** The account an event names (assigned or asked to review, or no longer), if it's one. */
function namedOf(event: Events.Val): number | null {
  const p = event.payload;
  const n = event.type.endsWith("assigned") ? p.assignee : p.reviewer;
  return typeof n === "number" ? n : null;
}

/** Whom an event's text mentions; for an edit, only whom it newly names (its payload's `named`). */
function mentionsOf(event: Events.Val): readonly number[] {
  if (event.type !== "issues.edited" && event.type !== "pulls.edited")
    return event.mentions ?? [];
  const named = event.payload.named;
  if (!Array.isArray(named)) return [];
  const items: readonly unknown[] = named;
  return items.filter((id) => typeof id === "number");
}

const TOLD_REASONS: readonly Inbox.Reason[] = [
  "delegated",
  "review_requested",
  "mention",
  "team_mention",
  "assign",
  "comment",
  "decision",
  "answer",
  "reply",
  "state_change",
  "goal_closed",
  "next",
];

/** Whom an event tells by name: its payload's `tell`, `[{accountId, reason}]`, as far as it reads. */
/** The most accounts one event's `tell` reaches; the rest are dropped. */
const TELL_MAX = 20;

/** Whom an event tells by name, and how a comment that mentions them asked to be heard. */
interface Told {
  readonly accountId: number;
  readonly reason: Inbox.Reason;
  readonly reach: Inbox.ReachChoice | null;
  readonly mine?: boolean;
}

const reachOf = (v: unknown): Inbox.ReachChoice | null =>
  v === "now" || v === "send" ? v : null;

/**
 * How `accountId` was asked to hear an event's text: its payload's judged choices (issues-reach.ts),
 * which name only those it mentions; or one for everyone it tells (a hook's comment).
 */
function choiceFor(
  event: Events.Val,
  accountId: number,
): Inbox.ReachChoice | null {
  const reach = event.payload.reach;
  if (reach === "send") return reach;
  return typeof reach === "object" && reach !== null
    ? reachOf(Reflect.get(reach, String(accountId)))
    : null;
}

function toldOf(event: Events.Val): Told[] {
  const tell = event.payload.tell;
  if (!Array.isArray(tell)) return [];
  // Bounded so a payload can't fan out without limit: a decision names a handful of accounts.
  const items: readonly unknown[] = tell.slice(0, TELL_MAX);
  const out: Told[] = [];
  for (const t of items) {
    if (typeof t !== "object" || t === null) continue;
    const accountId: unknown = Reflect.get(t, "accountId");
    const given: unknown = Reflect.get(t, "reason");
    const reason = TOLD_REASONS.find((r) => r === given);
    if (typeof accountId === "number" && reason !== undefined)
      out.push({
        accountId,
        reason,
        reach: reachOf(Reflect.get(t, "reach")),
        ...(Reflect.get(t, "mine") === true ? { mine: true } : {}),
      });
  }
  return out;
}

/**
 * An issue file's event (the record pass's diff, record-ops.ts): it has no issue row, so it tells
 * exactly whom its payload names, never the actor, with the file as its subject.
 */
function recordFile(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
): void {
  const { entity } = context;
  const path = event.subject.id;
  const title =
    typeof event.payload.title === "string" ? event.payload.title : path;
  const number =
    typeof event.payload.number === "number" ? event.payload.number : undefined;
  const told = toldOf(event);
  const recipients = NotifyRecipients.recipients({
    type: event.type,
    actorId: event.actor?.accountId ?? null,
    authorId: 0,
    assignees: [],
    mentions: [],
    // A file's team mentions are folded into its tells by the record pass (plat-md's shape).
    teamMentions: [],
    named: null,
    told,
  });
  const base: Inbox.Delivery = {
    event: "r" + String(entity.repoId) + "." + String(event.seq),
    repo: {
      repoId: entity.repoId,
      tenantId: entity.tenantId,
      visibility: entity.visibility,
    },
    subject: {
      type: "File",
      number,
      path,
      title,
      url:
        "/repos/" +
        String(entity.repoId) +
        "/record/file?path=" +
        encodeURIComponent(path),
    },
    reason: null,
    involved: {
      kind: "file",
      key: path,
      title,
      authorId: null,
      updatedAt: event.at,
    },
    actor:
      event.actor === null
        ? null
        : ActorRef.actorRef(event.actor.accountId, event.actor.ownerId),
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    at: event.at,
  };
  const stateOf = (
    accountId: number,
    reason: Inbox.Reason | null,
  ): Inbox.SlotState => {
    const { subject, own } = NotifyState.fileChange(event, accountId);
    return NotifyState.stateFor(event, base.event, subject, own, reason);
  };
  for (const [accountId, reason] of recipients)
    outbox.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        ...base,
        reason,
        state: stateOf(accountId, reason),
        reach: told.find((x) => x.accountId === accountId)?.reach ?? null,
      },
    });
  // The actor's own change, where it's one of the file's people: a look, as on an issue.
  if (event.actor !== null && event.payload.look === true)
    outbox.put(Notify.inboxDest(event.actor.accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        ...base,
        look: true,
        state: stateOf(event.actor.accountId, null),
      },
    });
}

/** Notify each recipient of `event` through `outbox`; nothing for a type that notifies no one. */
function record(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
): void {
  if (!NotifyRecipients.notifies(event.type)) return;
  if (event.subject.kind === "file") {
    recordFile(context, event, outbox);
    return;
  }
  const number = itemNumber(event);
  if (number === null) return;
  const { sql, entity } = context;
  const row = IssuesSql.selectRow(sql, number);
  if (row === undefined) return;
  const named = namedOf(event);
  const recipients = NotifyRecipients.recipients({
    type: event.type,
    actorId: event.actor?.accountId ?? null,
    authorId: row.authorId,
    assignees: IssuesSql.selectAssignees(sql, number),
    mentions: mentionsOf(event),
    teamMentions: event.teamMentions ?? [],
    named,
    told: toldOf(event),
  });
  const isPull = row.isPull !== 0;
  const base: Inbox.Delivery = {
    event: "r" + String(entity.repoId) + "." + String(event.seq),
    repo: {
      repoId: entity.repoId,
      tenantId: entity.tenantId,
      visibility: entity.visibility,
    },
    subject: {
      type: isPull ? "PullRequest" : "Issue",
      number,
      title: row.title,
      url:
        "/repos/" +
        String(entity.repoId) +
        (isPull ? "/pulls/" : "/issues/") +
        String(number),
    },
    reason: null,
    involved: {
      kind: isPull ? "pull" : "issue",
      key: String(number),
      title: row.title,
      authorId: row.authorId,
      updatedAt: row.updatedAt,
    },
    actor:
      event.actor === null
        ? null
        : ActorRef.actorRef(event.actor.accountId, event.actor.ownerId),
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    at: event.at,
  };
  const change = NotifyState.subjectChange(sql, event, row);
  const stateOf = (
    accountId: number,
    reason: Inbox.Reason | null,
  ): Inbox.SlotState =>
    NotifyState.stateFor(
      event,
      base.event,
      change,
      accountId === named
        ? NotifyState.namedChange(event.type)
        : NotifyState.UNCHANGED,
      reason,
    );
  for (const [accountId, reason] of recipients) {
    // Told what it says another way (IssuesOps.CommentPost.heard).
    if (accountId === event.payload.heard) continue;
    outbox.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        ...base,
        reason,
        state: stateOf(accountId, reason),
        reach: choiceFor(event, accountId),
      },
    });
  }
  // The actor's own change is a look: their thread on the item is read up to it.
  if (event.actor !== null)
    outbox.put(Notify.inboxDest(event.actor.accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        ...base,
        look: true,
        state: stateOf(event.actor.accountId, null),
      },
    });
}

export { record };
