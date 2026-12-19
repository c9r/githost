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
import type * as Inbox from "../inbox/inbox.ts";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as Words from "../events/words.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as IssuesRefs from "../issues/issues-refs.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RecordSql from "../record/record-sql.ts";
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
 * which name only those it mentions, or say how everyone else hears it too (a mod's comment).
 */
function choiceFor(
  event: Events.Val,
  accountId: number,
): Inbox.ReachChoice | null {
  const reach = event.payload.reach;
  if (typeof reach !== "object" || reach === null) return null;
  return (
    reachOf(Reflect.get(reach, String(accountId))) ??
    reachOf(Reflect.get(reach, IssuesReach.EVERYONE))
  );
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

/** An issue file's delivery, before whom it tells and what. */
function fileBase(
  entity: Repo.Context["entity"],
  event: Events.Val,
): Inbox.Delivery {
  const path = event.subject.id;
  const title =
    typeof event.payload.title === "string" ? event.payload.title : path;
  const number =
    typeof event.payload.number === "number" ? event.payload.number : undefined;
  return {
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
  const base = fileBase(entity, event);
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
  /** The event that mentions the teams, by its seq in the log. */
  readonly seq: number;
  /** The organization whose teams they are: the repository's owner when it was written. */
  readonly orgId: number;
  readonly slugs: readonly string[];
  /** Everyone up to this account has been told. */
  readonly after: number;
  /** Failures in a row at this page. */
  readonly tries: number;
  /** The teams a text mentioned before an edit or a delete: their members hold what it says now. */
  readonly words?: true | undefined;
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
  /** Who may hold words the event edited or deleted, rather than who hears of it. */
  readonly words?: true | undefined;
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

/**
 * notify/named-page: a text that named issues here (`numbers`) was edited or deleted, and whoever holds
 * a line its naming made is told the words as they stand, a page of the first issue's subscribers a
 * turn. A text here is read here; one from another repository comes with its words (`said`).
 */
interface NamedPageMessage {
  readonly type: "notify/named-page";
  readonly numbers: readonly number[];
  readonly sourceRepoId: number;
  readonly sourceNumber: number;
  /** The text: a comment, or null for the source's body. */
  readonly commentId: number | null;
  /**
   * From another repository, public when it sent them: its title and the sentence naming the issue
   * as they stand there ("" when none does). Absent for a source here.
   */
  readonly said?: { readonly title: string; readonly sentence: string };
  /** Past this account in the first issue's subscribers. */
  readonly after: number;
}

function enqueueNamedPage(
  sql: Repo.Context["sql"],
  message: Omit<NamedPageMessage, "type">,
): void {
  if (message.numbers.length === 0) return;
  const queued: NamedPageMessage = { type: "notify/named-page", ...message };
  QueueSql.enqueue(sql, queued, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * One page of notify/named-page: the first issue's subscribers, ever, who may hold the line the text's
 * naming made, each told its words as they stand under the text's own facet (NotifyState.referencedKey),
 * "" when it names the issue no more. An issue the text never first named (another text of the source
 * did, or it was never recorded) is passed over. Then the next page, or the next issue.
 */
function recordNamedPage(
  context: Pick<Repo.Context, "sql" | "entity">,
  message: NamedPageMessage,
  outbox: Notify.Outbox,
  at: number,
): void {
  const { sql, entity } = context;
  const [number, ...rest] = message.numbers;
  if (number === undefined) return;
  const next = (): void => {
    enqueueNamedPage(sql, { ...message, numbers: rest, after: 0 });
  };
  const here = message.sourceRepoId === entity.repoId;
  const row = IssuesSql.selectRow(sql, number);
  const named =
    row === undefined
      ? undefined
      : IssuesSql.selectCrossReferenceText(
          sql,
          number,
          message.sourceRepoId,
          message.sourceNumber,
        );
  if (
    row === undefined ||
    named === undefined ||
    (here && named !== message.commentId) ||
    (!here && message.said === undefined)
  ) {
    next();
    return;
  }
  const page = IssuesSql.selectEverSubscribed(
    sql,
    number,
    message.after,
    Notify.PARTICIPANT_PAGE,
  );
  const last = page.at(-1);
  if (page.length === Notify.PARTICIPANT_PAGE && last !== undefined)
    enqueueNamedPage(sql, { ...message, after: last });
  else next();
  if (page.length === 0) return;
  const key = NotifyState.referencedKey(
    message.sourceRepoId,
    message.sourceNumber,
    message.commentId,
  );
  // Its version: this log's newest, so it replaces what the reference's own event told.
  const v = EventsSql.lastSeq(sql);
  const delivery: Inbox.Delivery = {
    ...subjectBase(
      entity,
      row,
      "r" + String(entity.repoId) + ".n" + String(v) + "." + key,
      null,
      at,
    ),
    reason: null,
    involved: null,
    rewrite: true,
    state: {
      v,
      now: { [key]: namedNow(sql, message, number) },
      was: { [key]: "" },
    },
  };
  for (const id of page)
    outbox.put(Notify.inboxDest(id), { type: "inbox/delivery", at, delivery });
}

/** The reference's facet as its text stands: what notify-state.ts wrote at first, or "" when it names `number` no more. */
function namedNow(
  sql: Repo.Context["sql"],
  message: NamedPageMessage,
  number: number,
): string {
  if (message.said !== undefined)
    return message.said.sentence === ""
      ? ""
      : JSON.stringify({
          from: "public",
          number: message.sourceNumber,
          title: message.said.title,
          words: message.said.sentence,
          repoId: message.sourceRepoId,
        } satisfies Inbox.Referenced);
  const source = IssuesSql.selectRow(sql, message.sourceNumber);
  const comment =
    message.commentId === null
      ? undefined
      : IssuesSql.selectCommentRow(sql, message.commentId);
  const text =
    message.commentId === null
      ? source?.body
      : comment === undefined || comment.deletedAt !== null
        ? undefined
        : comment.body;
  const words =
    text === undefined ? undefined : IssuesRefs.sentenceNaming(text, number);
  return source === undefined || words === undefined || words === ""
    ? ""
    : JSON.stringify({
        from: "here",
        number: message.sourceNumber,
        title: source.title,
        words,
      } satisfies Inbox.Referenced);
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
  words: boolean,
): void {
  if (words) {
    if (event.subject.kind === "file") {
      if (typeof after === "string") rewriteFile(context, event, outbox, after);
    } else if (typeof after === "number")
      rewrite(context, event, outbox, after);
    return;
  }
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
  hear(context, event, outbox);
  // Last, so whoever hears of a delete and holds its words is told in that order.
  if (event.subject.kind === "file") {
    // From the queue, all of it: one push can edit comments on hundreds of files.
    if (NotifyState.editsFile(event))
      enqueueParticipantPage(context.sql, {
        seq: event.seq,
        after: "",
        words: true,
      });
  } else if (Words.wrote(event) === "changed")
    rewrite(context, event, outbox, null);
}

/** Tell whom `event` tells. */
function hear(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
): void {
  const told = toldOf(event);
  if (!NotifyRecipients.notifies(event.type, told.length)) return;
  const rest = event.teamMentions?.rest ?? null;
  if (rest !== null)
    enqueueTeamPage(context.sql, {
      seq: event.seq,
      orgId: context.entity.ownerId,
      ...rest,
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

// ---- words edited or deleted ----

/** A delivery that only replaces words already held: no reason, so nothing is told (Inbox.Delivery). */
const rewriting = (
  base: Inbox.Delivery,
  event: Events.Val,
  change: NotifyState.Change,
): Inbox.Delivery => ({
  ...base,
  // Its own event: a delete's recipients have the event itself already.
  event: base.event + ".words",
  reason: null,
  involved: null,
  rewrite: true,
  state: { v: event.seq, ...change },
});

/**
 * A comment or review was edited, deleted or restored: everyone its line may have gone to holds what
 * it says now. That's whoever the item ever subscribed, unsubscribed since or not and whatever its
 * state, its author and assignees, whoever changed it, and the members of the teams it mentioned
 * before. An Inbox that holds none of its words does nothing with this.
 */
function rewrite(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  /** Null for the event itself; a later page of those subscribed, after this account. */
  after: number | null,
): void {
  const { sql, entity } = context;
  const number = itemNumber(event);
  const row = number === null ? undefined : IssuesSql.selectRow(sql, number);
  if (number === null || row === undefined) return;
  const page = IssuesSql.selectEverSubscribed(
    sql,
    number,
    after ?? 0,
    Notify.PARTICIPANT_PAGE,
  );
  const last = page.at(-1);
  if (page.length === Notify.PARTICIPANT_PAGE && last !== undefined)
    enqueueParticipantPage(sql, { seq: event.seq, after: last, words: true });
  const delivery = rewriting(
    itemBase(entity, event, row),
    event,
    NotifyState.rewroteFacet(sql, event, false),
  );
  const holders = new Set(page);
  if (after === null) {
    holders.add(row.authorId);
    for (const id of IssuesSql.selectAssignees(sql, number)) holders.add(id);
    if (event.actor !== null) holders.add(event.actor.accountId);
    const slugs = Words.teamsIn(Words.priorBody(sql, event.subject) ?? "");
    if (slugs.length > 0 && entity.ownerId === entity.tenantId)
      enqueueTeamPage(sql, {
        seq: event.seq,
        orgId: entity.ownerId,
        slugs,
        after: 0,
        tries: 0,
        words: true,
      });
  }
  for (const id of holders)
    outbox.put(Notify.inboxDest(id), {
      type: "inbox/delivery",
      at: event.at,
      delivery,
    });
}

/**
 * A page of the teams a text mentioned before `event` changed it. Those the item never subscribed
 * hold its words only for the mention, so a text that names its teams no longer takes them back:
 * a later edit wouldn't find them.
 */
function rewriteTeamPage(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  members: readonly number[],
  slugs: readonly string[],
): void {
  const { sql, entity } = context;
  const number = itemNumber(event);
  const row = number === null ? undefined : IssuesSql.selectRow(sql, number);
  if (number === null || row === undefined) return;
  const text = Words.currentBody(sql, event);
  const named = new Set(Words.teamsIn(text ?? ""));
  const delivery = rewriting(
    itemBase(entity, event, row),
    event,
    NotifyState.rewroteFacet(sql, event, !slugs.every((s) => named.has(s))),
  );
  const told = IssuesSql.selectSubscribedOf(sql, number, members);
  for (const id of members)
    if (!told.has(id))
      outbox.put(Notify.inboxDest(id), {
        type: "inbox/delivery",
        at: event.at,
        delivery,
      });
}

/** The accounts a payload's field names. */
const idsIn = (v: unknown): number[] => {
  const list: readonly unknown[] = Array.isArray(v) ? v : [];
  return list.filter((id) => typeof id === "number");
};

/** An issue file's comments edited or deleted: as `rewrite`, for those the file's lines go to. */
function rewriteFile(
  context: Pick<Repo.Context, "sql" | "entity">,
  event: Events.Val,
  outbox: Notify.Outbox,
  /** "" for the first page, with everyone the event names; a later one of commenters, after this added_by. */
  after: string,
): void {
  const { sql, entity } = context;
  const change = NotifyState.fileRewrote(sql, event, false);
  const base = fileBase(entity, event);
  const path = event.subject.id;
  const page = fileParticipants(sql, path, after);
  if (page.next !== null)
    enqueueParticipantPage(sql, {
      seq: event.seq,
      after: page.next,
      words: true,
    });
  const dropped = new Set(idsIn(event.payload.dropped));
  const holders = new Set(page.ids);
  if (after === "") {
    for (const id of idsIn(event.payload.held)) holders.add(id);
    for (const t of toldOf(event)) holders.add(t.accountId);
    if (event.actor !== null) holders.add(event.actor.accountId);
  }
  const put = (id: number, words: NotifyState.Change) =>
    outbox.put(Notify.inboxDest(id), {
      type: "inbox/delivery",
      at: event.at,
      delivery: rewriting(base, event, words),
    });
  for (const id of holders) if (!dropped.has(id)) put(id, change);
  if (after === "")
    for (const id of dropped)
      put(id, NotifyState.fileRewrote(sql, event, true));
}

/**
 * A run that failed or timed out (ci-jobs-ops.ts failedTell), or waits for approval (recordRun's
 * `asks`): it tells exactly whom its payload names, whoever started it among them, with the run as its
 * subject. An approval is asked on the run's pull request where it has one, so a pull request's
 * workflows and its every push are one line; its approval takes that back, and whoever gave it has
 * seen it.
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
  const approval = NotifyState.approvalChange(event);
  const pull = event.payload.pull;
  const subject: Inbox.Subject =
    approval !== null && typeof pull === "number"
      ? {
          type: "PullRequest",
          number: pull,
          title,
          url: "/repos/" + String(entity.repoId) + "/pulls/" + String(pull),
        }
      : {
          type: "CheckSuite",
          id: runId,
          title,
          url: "/repos/" + String(entity.repoId) + "/actions/runs/" + runId,
        };
  const approver =
    event.type === "runs.approved" &&
    told.some((t) => t.accountId === event.actor?.accountId)
      ? event.actor
      : null;
  const all: [number, Inbox.Reason | null][] = [...recipients];
  if (approver !== null) all.push([approver.accountId, null]);
  for (const [accountId, reason] of all)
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
        subject,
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
          approval,
          NotifyState.UNCHANGED,
          reason,
        ),
        look: reason === null,
        admin: false,
        reach: null,
        at: event.at,
      },
    });
}

/** A later page of the teams `event` mentions: tells those of `members` nothing else told. */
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
 * later page of a mentioned team's members (`team`), or a later page of participants.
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

/**
 * Whom a closing pull request's held runs had asked for approval, each with what that takes back: a
 * run nobody needs stops waiting for them. Empty for any other event. Reopened, its new runs ask again.
 */
function approvalsOver(
  sql: Repo.Context["sql"],
  type: Events.Type,
  number: number,
): Map<number, NotifyState.Change> {
  const out = new Map<number, NotifyState.Change>();
  if (type !== "pulls.closed") return out;
  const head = PullsSql.selectRow(sql, number)?.headOid;
  if (head === undefined) return out;
  const workflows = new Map<number, string[]>();
  for (const run of CiRunsSql.selectWaiting(sql, head))
    for (const id of run.approvers)
      workflows.set(id, [...(workflows.get(id) ?? []), run.workflow]);
  for (const [id, paths] of workflows)
    out.set(id, NotifyState.approvalsOver(paths, head));
  return out;
}

/** An issue's or a pull request's delivery, before whom it tells and what. */
function itemBase(
  entity: Repo.Context["entity"],
  event: Events.Val,
  row: IssuesSql.IssueRow,
): Inbox.Delivery {
  return subjectBase(
    entity,
    row,
    "r" + String(entity.repoId) + "." + String(event.seq),
    event.actor === null
      ? null
      : ActorRef.actorRef(event.actor.accountId, event.actor.ownerId),
    event.at,
  );
}

/** A delivery about issue or pull request `row`, under the delivery's own id. */
function subjectBase(
  entity: Repo.Context["entity"],
  row: IssuesSql.IssueRow,
  id: string,
  actor: Inbox.ActorRef | null,
  at: number,
): Inbox.Delivery {
  const { number } = row;
  const isPull = row.isPull !== 0;
  return {
    event: id,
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
    actor,
    retiredMentionId: null,
    watch: null,
    state: null,
    look: false,
    admin: false,
    at,
  };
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
  const teamMentions =
    pass.kind === "team"
      ? pass.members
      : pass.kind === "all"
        ? (event.teamMentions?.members ?? [])
        : [];
  const only: Inbox.Reason | null =
    pass.kind === "team" ? "team_mention" : null;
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
  const base = itemBase(entity, event, row);
  const change = NotifyState.subjectChange(sql, event, row);
  const over = approvalsOver(sql, event.type, number);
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
        : (over.get(accountId) ?? NotifyState.UNCHANGED),
      reason,
    );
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
      },
    });
  }
  // Asked to approve its runs and told nothing else of the close: only that they no longer wait.
  if (pass.kind === "all")
    for (const [accountId, approvals] of over)
      if (!recipients.has(accountId) && accountId !== event.actor?.accountId)
        outbox.put(Notify.inboxDest(accountId), {
          type: "inbox/delivery",
          at: event.at,
          delivery: {
            ...base,
            reason: "approval_requested",
            state: NotifyState.stateFor(
              event,
              base.event,
              approvals,
              NotifyState.UNCHANGED,
              "approval_requested",
            ),
            reach: null,
          },
        });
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
        state: stateOf(event.actor.accountId, null),
      },
    });
}

export type { NamedPageMessage, ParticipantPageMessage, TeamPageMessage };
export {
  enqueueNamedPage,
  enqueueTeamPage,
  record,
  recordNamedPage,
  recordParticipantPage,
  recordTeamPage,
  rewriteTeamPage,
};
