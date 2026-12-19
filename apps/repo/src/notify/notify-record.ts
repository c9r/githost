// The notify recorder (program notebooks/notify-at-ingest.md): run by collab's one Record.event in
// the transaction that appended the event. It reads the item, its assignees and its requested
// reviewers from DO SQL, computes the recipients, and puts one notification per recipient on the
// outbox, with the actor's own look beside them. It makes no call. Its writes are bounded by the
// item's caps: the author, MAX_ASSIGNEES assignees, one named account and the mentions one text
// resolved (MAX_LOOKUP at most). The teams it mentions and the item's earlier commenters have no
// cap: their first page is told here, and the rest a page a message (notify-actor.ts).
import { REASONS, REASON_NAMES } from "@githost/github-shapes/notifications";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ActorRef from "../inbox/actor-ref.ts";
import type * as Events from "../events/events.ts";
import * as Words from "../events/words.ts";
import type * as Inbox from "../inbox/inbox.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RecordSql from "../record/record-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as Notify from "./notify.ts";
import * as NotifyAsked from "./notify-asked.ts";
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

/** The team an event asks to review, or no longer does. */
function teamAskedOf(event: Events.Val): number | null {
  const { team } = event.payload;
  return (event.type === "pulls.review_requested" ||
    event.type === "pulls.review_request_removed") &&
    typeof team === "number"
    ? team
    : null;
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

/** The reasons an event's `tell` may name: github-shapes' reasons table marks them. */
const TOLD_REASONS: readonly Inbox.Reason[] = REASON_NAMES.filter(
  (r) => REASONS[r].told,
);

/** Whom an event tells by name: its payload's `tell`, `[{accountId, reason}]`, as far as it reads. */
/** The most accounts one event's `tell` reaches; the rest are dropped. */
const TELL_MAX = 20;

/** Whom an event tells by name, and how a comment that mentions them asked to be heard. */
interface Told {
  readonly accountId: number;
  readonly reason: Inbox.Reason;
  readonly reach: Inbox.ReachChoice | null;
  /** The actor, told of its own act (ci-jobs-ops.ts failedTell). */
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
  /** Null for the event itself; a later page of its participants, after this added_by. */
  participantsAfter: string | null,
): void {
  const { entity, sql } = context;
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
    // A file's commenters are told below, a page at a time: its tells are capped (TELL_MAX).
    participants: [],
    unsubscribed: new Set(),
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
  // What it wrote, read once for everyone told.
  const wrote = NotifyState.fileWrote(sql, event);
  const stateOf = (
    accountId: number,
    reason: Inbox.Reason | null,
  ): Inbox.SlotState => {
    const { subject, own } = NotifyState.fileChange(event, accountId);
    return NotifyState.stateFor(
      event,
      base.event,
      wrote === NotifyState.UNCHANGED
        ? subject
        : NotifyState.both(subject ?? NotifyState.UNCHANGED, wrote),
      own,
      reason,
    );
  };
  // A new comment: who commented before hears it, those the tells didn't already reach.
  const actorId = event.actor?.accountId ?? null;
  const page =
    event.payload.commented === true
      ? fileParticipants(sql, path, participantsAfter ?? "")
      : null;
  for (const id of page?.ids ?? [])
    if (!recipients.has(id) && id !== actorId)
      outbox.put(Notify.inboxDest(id), {
        type: "inbox/delivery",
        at: event.at,
        delivery: {
          ...base,
          reason: "comment",
          state: stateOf(id, "comment"),
          reach: null,
        },
      });
  if (page !== null && page.next !== null)
    enqueueParticipantPage(sql, { seq: event.seq, after: page.next });
  // A later page tells its participants only.
  if (participantsAfter !== null) return;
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

interface TeamPageMessage {
  readonly type: "notify/team-page";
  /** The event that mentions the teams, or names one, by its seq in the log. */
  readonly seq: number;
  /** The organization whose teams they are: the repository's owner when it was written. */
  readonly orgId: number;
  readonly slugs: readonly string[];
  /** The one team the event asks to review (or no longer does), in place of the slugs. */
  readonly teamId?: number;
  /** Everyone up to this account has been told. */
  readonly after: number;
  /** Failures in a row at this page. */
  readonly tries: number;
}

function enqueueTeamPage(
  sql: Repo.Context["sql"],
  message: Omit<TeamPageMessage, "type">,
  scheduled?: number,
): void {
  const queued: TeamPageMessage = { type: "notify/team-page", ...message };
  QueueSql.enqueue(sql, queued, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled,
  });
}

/**
 * notify/participant-page: the next page of an item's earlier commenters to tell of event `seq`,
 * after `after` (an account id on a database issue, an added_by on an issue file).
 */
interface ParticipantPageMessage {
  readonly type: "notify/participant-page";
  readonly seq: number;
  readonly after: number | string;
}

function enqueueParticipantPage(
  sql: Repo.Context["sql"],
  message: Omit<ParticipantPageMessage, "type">,
): void {
  const queued: ParticipantPageMessage = {
    type: "notify/participant-page",
    ...message,
  };
  QueueSql.enqueue(sql, queued, { priority: Queue.PRIORITY_BACKGROUND });
}

/** A page of an issue file's commenters, by account, and the cursor past it when it's full. */
function fileParticipants(
  sql: Repo.Context["sql"],
  issue: string,
  after: string,
): { readonly ids: readonly number[]; readonly next: string | null } {
  const rows = RecordSql.selectCommentAuthors(
    sql,
    issue,
    after,
    Notify.PARTICIPANT_PAGE,
  );
  const ids = new Set<number>();
  for (const by of rows) {
    const who: unknown = JSON.parse(by);
    const id: unknown =
      typeof who === "object" && who !== null
        ? Reflect.get(who, "accountId")
        : null;
    if (typeof id === "number") ids.add(id);
  }
  const last = rows.at(-1);
  return {
    ids: [...ids],
    next:
      rows.length === Notify.PARTICIPANT_PAGE && last !== undefined
        ? last
        : null,
  };
}

/** A later page of `event`'s participants: tells those of them nothing else told. */
function recordParticipantPage(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  after: number | string,
): void {
  if (event.subject.kind === "file") {
    if (typeof after === "string") recordFile(context, event, outbox, after);
    return;
  }
  if (typeof after === "number")
    deliver(context, event, outbox, { kind: "participants", after });
}

/**
 * Notify each recipient of `event` through `outbox`; nothing for a type that notifies no one. The
 * teams it mentions and its earlier commenters past their first page go on from the queue, armed
 * in the same transaction.
 */
function record(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
): void {
  const told = toldOf(event);
  if (!NotifyRecipients.notifies(event.type, told.length)) {
    recordReword(context, event, outbox);
    return;
  }
  const rest = event.teamMentions?.rest ?? null;
  if (rest !== null)
    enqueueTeamPage(context.sql, {
      seq: event.seq,
      orgId: context.entity.ownerId,
      ...rest,
      tries: 0,
    });
  const teamId = teamAskedOf(event);
  if (teamId !== null)
    enqueueTeamPage(context.sql, {
      seq: event.seq,
      orgId: context.entity.ownerId,
      slugs: [],
      teamId,
      after: 0,
      tries: 0,
    });
  if (event.subject.kind === "file") {
    recordFile(context, event, outbox, null);
    return;
  }
  if (event.subject.kind === "run") {
    recordRun(context, event, outbox, told);
    return;
  }
  deliver(context, event, outbox, { kind: "all" });
}

/**
 * A run that failed or timed out (ci-jobs-ops.ts failedTell): it tells exactly whom its payload names,
 * whoever started it among them, with the run as its subject.
 */
function recordRun(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  told: readonly Told[],
): void {
  const { entity } = context;
  const runId = event.subject.id;
  const title =
    typeof event.payload.title === "string"
      ? event.payload.title
      : "Build " + runId;
  const recipients = NotifyRecipients.recipients({
    type: event.type,
    actorId: event.actor?.accountId ?? null,
    authorId: 0,
    assignees: [],
    mentions: [],
    participants: [],
    teamMentions: [],
    // A run has no thread to unsubscribe from: whoever it tells is told.
    unsubscribed: new Set(),
    named: null,
    told,
  });
  const id = "r" + String(entity.repoId) + "." + String(event.seq);
  for (const [accountId, reason] of recipients)
    outbox.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        event: id,
        repo: {
          repoId: entity.repoId,
          tenantId: entity.tenantId,
          visibility: entity.visibility,
        },
        subject: {
          type: "CheckSuite",
          id: runId,
          title,
          url: "/repos/" + String(entity.repoId) + "/actions/runs/" + runId,
        },
        reason,
        involved: null,
        actor:
          event.actor === null
            ? null
            : ActorRef.actorRef(event.actor.accountId, event.actor.ownerId),
        retiredMentionId: null,
        watch: null,
        state: NotifyState.stateFor(
          event,
          id,
          null,
          NotifyState.UNCHANGED,
          reason,
        ),
        look: false,
        admin: false,
        reach: null,
        at: event.at,
      },
    });
}

/**
 * A page of the teams `event` mentions, telling those of `members` nothing else told; or of the team
 * it asks to review, telling each as if it named them.
 */
function recordTeamPage(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  members: readonly number[],
): void {
  deliver(context, event, outbox, { kind: "team", members });
}

/**
 * Which of an event's people a pass tells: everyone with its first page of participants (`all`), a
 * page of a team's members (`team`: one it mentions, or asks to review), or a later page of participants.
 */
type Pass =
  | { readonly kind: "all" }
  | { readonly kind: "team"; readonly members: readonly number[] }
  | { readonly kind: "participants"; readonly after: number };

/** Whether the event closes its item: the last its subscribers hear while it's closed. */
const isClosing = (type: Events.Type): boolean =>
  type === "issues.closed" ||
  type === "pulls.closed" ||
  type === "pulls.merged";

/** A delivery about an issue or a pull request, with nothing in it yet for anyone. */
function itemDelivery(
  entity: Repo.Context["entity"],
  event: Events.Val,
  row: IssuesSql.IssueRow,
  number: number,
): Inbox.Delivery {
  const isPull = row.isPull !== 0;
  return {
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
}

/**
 * Words that were asking someone changed: each of `accounts`, who may have been asked by them, hears
 * only that, so the copy their Inbox keeps follows the original.
 */
function reword(
  accounts: Iterable<number>,
  at: number,
  base: Inbox.Delivery,
  edited: Inbox.Asked,
  outbox: Notify.Outbox,
): void {
  for (const accountId of accounts)
    outbox.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at,
      delivery: { ...base, involved: null, asked: edited },
    });
}

/** An event that tells no one of itself (a comment edited), where its words had asked someone. */
function recordReword(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
): void {
  if (Words.wrote(event) !== "changed") return;
  const { sql, entity } = context;
  const number = itemNumber(event);
  const row = number === null ? undefined : IssuesSql.selectRow(sql, number);
  if (number === null || row === undefined) return;
  const edited = NotifyAsked.edited(sql, event, row);
  if (edited !== null)
    // Whoever changed them too, if they were asked: nothing else reaches them of it.
    reword(
      NotifyAsked.askedOn(sql, row),
      event.at,
      itemDelivery(entity, event, row, number),
      edited,
      outbox,
    );
}

/** An issue's or a pull request's event to whom `pass` tells. */
function deliver(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  pass: Pass,
): void {
  const number = itemNumber(event);
  if (number === null) return;
  const { sql, entity } = context;
  // An issue file's has no row: its people are told by its own record.file_changed.
  const row = IssuesSql.selectRow(sql, number);
  if (row === undefined) return;
  const named = namedOf(event);
  const told = toldOf(event);
  const asksTeam = pass.kind === "team" && teamAskedOf(event) !== null;
  // Withdrawn from the team, a review asked of a member by name still stands.
  const byName = new Set(
    asksTeam && event.type === "pulls.review_request_removed"
      ? PullsSql.selectReviewers(sql, number).accounts
      : [],
  );
  const teamAsked = asksTeam ? pass.members.filter((m) => !byName.has(m)) : [];
  const isNamed = (accountId: number): boolean =>
    accountId === named || teamAsked.includes(accountId);
  const teamMentions = asksTeam
    ? []
    : pass.kind === "team"
      ? pass.members
      : pass.kind === "all"
        ? (event.teamMentions?.members ?? [])
        : [];
  const only: Inbox.Reason | null =
    pass.kind !== "team"
      ? null
      : asksTeam
        ? "review_requested"
        : "team_mention";
  // Its subscribers hear it while it's open, and hear it close (subscriptions stop there).
  const page =
    pass.kind !== "team" &&
    NotifyRecipients.heardByParticipants(event.type) &&
    (row.state === "open" || isClosing(event.type))
      ? IssuesSql.selectSubscribers(
          sql,
          number,
          pass.kind === "participants" ? pass.after : 0,
          Notify.PARTICIPANT_PAGE,
        )
      : [];
  const assignees = IssuesSql.selectAssignees(sql, number);
  const input: NotifyRecipients.Input = {
    type: event.type,
    actorId: event.actor?.accountId ?? null,
    authorId: row.authorId,
    assignees,
    mentions: mentionsOf(event),
    participants: page,
    unsubscribed: IssuesSql.selectUnsubscribed(sql, number, [
      row.authorId,
      ...assignees,
    ]),
    teamMentions,
    teamAsked,
    named,
    handedBack: event.payload.handedFrom !== undefined,
    told,
  };
  const recipients = NotifyRecipients.recipients(input);
  // A later page tells only those its participants add: everyone else was told with the event.
  const already =
    pass.kind === "participants"
      ? NotifyRecipients.recipients({ ...input, participants: [] })
      : null;
  const last = page.at(-1);
  if (page.length === Notify.PARTICIPANT_PAGE && last !== undefined)
    enqueueParticipantPage(sql, { seq: event.seq, after: last.accountId });
  const item = itemDelivery(entity, event, row, number);
  // Told by its team as well as by the event itself (an assignee, say), both reach an Inbox.
  const base: Inbox.Delivery = asksTeam
    ? { ...item, event: item.event + ":team" }
    : item;
  const change = NotifyState.subjectChange(sql, event, row);
  const stateOf = (
    accountId: number,
    reason: Inbox.Reason | null,
  ): Inbox.SlotState =>
    NotifyState.stateFor(
      event,
      base.event,
      change,
      isNamed(accountId)
        ? NotifyState.namedChange(event.type)
        : NotifyState.UNCHANGED,
      reason,
    );
  const edited = NotifyAsked.edited(sql, event, row);
  // Changed words go only to whoever the item may have asked: nobody else's Inbox keeps a copy.
  const mayAsk =
    edited === null ? new Set<number>() : NotifyAsked.askedOn(sql, row);
  for (const [accountId, reason] of recipients) {
    if (only !== null && reason !== only) continue;
    if (already?.has(accountId) === true) continue;
    outbox.put(Notify.inboxDest(accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        ...base,
        reason,
        state: stateOf(accountId, reason),
        reach: choiceFor(event, accountId),
        asked:
          NotifyAsked.asked(
            sql,
            event,
            row,
            reason,
            accountId === named,
            teamAsked.includes(accountId),
          ) ?? (mayAsk.has(accountId) ? edited : null),
      },
    });
  }
  if (edited !== null && pass.kind === "all")
    reword(
      // Those told above, and the actor below, have them already.
      [...mayAsk].filter(
        (id) => !recipients.has(id) && id !== event.actor?.accountId,
      ),
      event.at,
      base,
      edited,
      outbox,
    );
  // The actor's own change is a look: their thread on the item is read up to it. Not a reference
  // from another repository: its writer acted there, and may not read here (issues-xref.ts). Nor a
  // retired agent's work handed on: done as its heir, who hasn't seen it, and whose look would read
  // the agent's own unheard line, passed to them just before (heir/handoff-ops.ts), unsettled.
  if (
    event.actor !== null &&
    pass.kind === "all" &&
    input.handedBack !== true &&
    !(
      event.type === "issues.cross_referenced" &&
      event.payload["from"] !== "here"
    )
  )
    outbox.put(Notify.inboxDest(event.actor.accountId), {
      type: "inbox/delivery",
      at: event.at,
      delivery: {
        ...base,
        look: true,
        asked: mayAsk.has(event.actor.accountId) ? edited : null,
        state: NotifyState.stateFor(
          event,
          base.event,
          change,
          NotifyState.actorChange(event.type, event.actor.accountId === named),
          null,
        ),
      },
    });
}

export type { ParticipantPageMessage, TeamPageMessage };
export { enqueueTeamPage, record, recordParticipantPage, recordTeamPage };
