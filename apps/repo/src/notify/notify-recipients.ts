// Who an issue or pull request event notifies, and why (the gateway's rule, issues/store.ts
// record()): the author, each assignee and each mention, with the event's own reason in place of
// the author's where it has one, the one it names (an assignee, a requested reviewer) last, and
// the actor never. Those subscribed hear later comments and changes of state, as on GitHub, and one who
// unsubscribed hears only what names them (a mention, an assignment, a review asked of them). One reason per account and event: ranking across events is the Inbox's (slots).
import type * as Events from "../events/events.ts";
import type * as Inbox from "../inbox/inbox.ts";
import type * as Issues from "../issues/issues.ts";
import type * as Notify from "./notify.ts";

/** What the recipients are computed from: the event and its item, as the transaction holds them. */
interface RecipientsInput {
  readonly type: Events.Type;
  readonly actorId: number | null;
  readonly authorId: number;
  readonly assignees: readonly number[];
  readonly mentions: readonly number[];
  /**
   * A page of its subscribers (Notify.PARTICIPANT_PAGE at most), with what subscribed each: one who
   * took part hears as a commenter (`comment`), one subscribed otherwise (a status, a watch) as
   * `subscribed`.
   */
  readonly participants: readonly {
    readonly accountId: number;
    readonly reason: Issues.SubscribedBy;
  }[];
  /** Those of the author, assignees and subscribers who unsubscribed themselves. */
  readonly unsubscribed: ReadonlySet<number>;
  /** The members of the teams it mentions: told only where nothing else tells them. */
  readonly teamMentions: readonly number[];
  /** The members of the team the event names (asked to review, or no longer): as if each were named. */
  readonly teamAsked?: readonly number[];
  /** The account the event names: an assigned account, or a requested reviewer. */
  readonly named: number | null;
  /**
   * A retired agent's work handed on: done as the account it names, which
   * is told all the same (docs/api/accounts.md), since githost did it, not that account.
   */
  readonly handedBack?: boolean;
  /** Whom an event tells by name, and why (a decision's holder and delegators). */
  readonly told: readonly {
    readonly accountId: number;
    readonly reason: Inbox.Reason;
    /** The actor, told of its own act: a run it triggered that failed (ci_activity). */
    readonly mine?: boolean;
  }[];
}

/** What the author is told, by event type; a type not here notifies no one. */
const AUTHOR_REASON: Partial<Readonly<Record<Events.Type, Inbox.Reason>>> = {
  "issues.opened": "author",
  "pulls.opened": "author",
  "issues.comment_created": "comment",
  // Named from another issue: its author, assignees and subscribers hear the sentence.
  "issues.cross_referenced": "subscribed",
  "pulls.review_submitted": "comment",
  "pulls.review_comment_created": "comment",
  "issues.closed": "state_change",
  "issues.reopened": "state_change",
  "pulls.closed": "state_change",
  "pulls.reopened": "state_change",
  "pulls.merged": "state_change",
  "pulls.ready_for_review": "state_change",
  "pulls.converted_to_draft": "state_change",
  "pulls.synchronized": "author",
  "issues.edited": "author",
  "pulls.edited": "author",
  // A comment taken back before it's read is never heard of: its count nets to nothing (slots).
  "issues.comment_deleted": "comment",
  "pulls.review_comment_deleted": "comment",
  "issues.assigned": "author",
  "pulls.assigned": "author",
  "pulls.review_requested": "author",
};

/**
 * What the account an event names is told. An assignment or a request taken back tells only its
 * own account, so one undone before it's read is never heard of (notify-state.ts).
 */
const NAMED_REASON: Partial<Readonly<Record<Events.Type, Inbox.Reason>>> = {
  "issues.assigned": "assign",
  "pulls.assigned": "assign",
  "pulls.review_requested": "review_requested",
  "issues.unassigned": "assign",
  "pulls.unassigned": "assign",
  "pulls.review_request_removed": "review_requested",
};

/**
 * Event types that tell exactly whom they name (`told`), and nobody else: a decision's events
 * tell its holder, its asker and its delegators, never the item's author for being the author.
 */
const TELLS_BY_NAME: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "decisions.asked",
  "decisions.delegated",
  "decisions.taken_back",
  "decisions.decided",
  "decisions.reopened",
  "decisions.withdrawn",
  "record.file_changed",
  // Its agent's, when stopping it turned this off; anyone else's doing tells nobody.
  "merge.auto_merge_disabled",
  "merge_queue.removed",
  // A run that failed or timed out tells whoever triggered it (ci_activity).
  "runs.completed",
]);

/** Of those, the types that are nobody's news when they tell nobody: not even their actor's look. */
const ONLY_WHEN_TOLD: ReadonlySet<Events.Type> = new Set<Events.Type>([
  "merge.auto_merge_disabled",
  "merge_queue.removed",
  "runs.completed",
]);

/** Does an event of this type, which names `told`, notify anyone? */
function notifies(type: Events.Type, told: number): boolean {
  if (ONLY_WHEN_TOLD.has(type) && told === 0) return false;
  return (
    AUTHOR_REASON[type] !== undefined ||
    NAMED_REASON[type] !== undefined ||
    TELLS_BY_NAME.has(type)
  );
}

/** Who took part hears what's said and done next: not an edit, an assignment or a push. */
function heardByParticipants(type: Events.Type): boolean {
  const reason = AUTHOR_REASON[type];
  return (
    reason === "comment" ||
    reason === "state_change" ||
    type === "issues.cross_referenced"
  );
}

/** Subscribed by taking part: heard as a commenter, as before subscriptions. */
const TOOK_PART: ReadonlySet<Issues.SubscribedBy> =
  new Set<Issues.SubscribedBy>([
    "author",
    "comment",
    "assign",
    "mention",
    "review",
  ]);

function recipientsOf(input: RecipientsInput): Notify.Recipients {
  const authorReason = AUTHOR_REASON[input.type];
  const out = new Map<number, Inbox.Reason>();
  // Who's told only for being in the thread: a team mention addresses them more closely.
  const onlyInThread = new Set<number>();
  if (TELLS_BY_NAME.has(input.type)) {
    // The first reason given an account is its own: the holder's before a delegator's.
    for (const t of input.told)
      if (!out.has(t.accountId)) out.set(t.accountId, t.reason);
    // Never the actor, unless the event tells it of its own act (a run it triggered failed).
    const mine = input.told.some(
      (t) => t.mine === true && t.accountId === input.actorId,
    );
    if (input.actorId !== null && !mine) out.delete(input.actorId);
    return out;
  }
  const namedReason = NAMED_REASON[input.type];
  if (authorReason !== undefined) {
    out.set(input.authorId, authorReason);
    for (const a of input.assignees) out.set(a, "assign");
    for (const m of input.mentions) out.set(m, "mention");
    if (heardByParticipants(input.type))
      for (const p of input.participants)
        if (!out.has(p.accountId)) {
          out.set(
            p.accountId,
            TOOK_PART.has(p.reason) ? "comment" : "subscribed",
          );
          onlyInThread.add(p.accountId);
        }
  }
  // One who unsubscribed hears only what names them: a mention here, or (below) the event naming them.
  for (const id of input.unsubscribed)
    if (out.get(id) !== "mention") out.delete(id);
  if (input.named !== null && namedReason !== undefined) {
    out.set(input.named, namedReason);
    onlyInThread.delete(input.named);
  }
  // The author is never asked to review their own.
  if (namedReason !== undefined)
    for (const m of input.teamAsked ?? [])
      if (m !== input.authorId) {
        out.set(m, namedReason);
        onlyInThread.delete(m);
      }
  // A team mention addresses its members: it outranks only being in the thread, so a member who
  // took part, or follows it, hears it as asked of them (and an agent is woken for it). Authoring,
  // being assigned, mentioned or named by the event stay the closer reason.
  for (const m of input.teamMentions)
    if (!out.has(m) || onlyInThread.has(m)) out.set(m, "team_mention");
  const handedToActor =
    input.handedBack === true && input.named === input.actorId;
  if (input.actorId !== null && !handedToActor) out.delete(input.actorId);
  return out;
}

export type { RecipientsInput as Input };
export { heardByParticipants, notifies, recipientsOf as recipients };
