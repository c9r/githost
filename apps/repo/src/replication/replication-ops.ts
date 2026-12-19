// The replication aspect's ops (program notebooks/events-log.md): the repository's log is its one
// outbox. A write appends its event (events/record.ts) with what it means to each destination, worked
// out in the write's transaction as things stood then (the payer's Tenant's items, translate; each
// recipient's notification, notify), on the event's own row, and ensures one coalesced
// `replication/fanout`. Anything else bound for a destination (a watch's copy, a decision, the Tenant's
// facts) is put on the log as a `stream.put` row, so one ordered path carries everything. The
// fan-out reads a page of the log past its cursor and calls each destination object once with its
// part. A destination that answers costs the repository no row: an event's fan-out costs its writer
// its one log row and, at most, the one fan-out message, however many hear it.
//
// A destination that fails is behind: its cursor row (stream_behind) and its items held in order
// (stream_held), retried by one coalesced `replication/retry` for it, with backoff. While it's behind, its
// new items are held behind the old, so it takes them in order. Caught up, its rows go.
//
// Seq: an item's is its log row's seq × SLOTS + its place among that row's items. Increasing per
// destination with gaps, and never reused, across transfers too. Receivers apply what's past their
// ack and ack again what isn't (tenant/ingest, inbox/stream). The fan-out's cursor is an item's seq,
// so a row that reaches more destinations than one step calls is gone through over several.
//
// A transfer changes the Tenant: each log row keeps the payer it was written under, so items go to
// the Tenant of their time. The old one's `repo/removed` is put as the transfer is recorded, and the
// new one gets the repository whole. An Inbox's stream takes the generation as its epoch.
//
// Gone or not yet there: 410 means the destination has moved past that epoch, and those items are
// dropped. A plain 404 is retried: objects are constructed explicitly, so a Tenant or Inbox not built
// yet answers 404 as a deleted one does. Only a 404 that lasts GIVE_UP_ATTEMPTS retries (about a day
// at the cap) is taken as gone, loudly, so a deleted account's stream doesn't hold the delete saga, or
// retry, forever.
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError, errorText } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as DefaultChecks from "../default-checks/default-checks.ts";
import * as EventsSql from "../events/events-sql.ts";
import type * as Events from "../events/events.ts";
import { decisionEntryOf, deliveryOf, onceOf } from "../inbox/inbox-json.ts";
import type * as Stream from "../inbox/stream/stream.ts";
import * as NotifyRecord from "../notify/notify-record.ts";
import type * as Notify from "../notify/notify.ts";
import { isEnded } from "../refs/refs.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Wiki from "../wiki/wiki.ts";
import { parseEvent } from "../tenant/ingest/ingest-ops.ts";
import type * as Ingest from "../tenant/ingest/ingest.ts";
import { isInt, isObject, isStr, isStrs } from "../tenant/tenant-parse.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as ReplicationSql from "./replication-sql.ts";
import {
  NONE_ADDED,
  facts,
  review,
  translate,
} from "./replication-translate.ts";
import {
  MAX_DELIVER_BYTES,
  MAX_DELIVER_EVENTS,
  type Body,
  type DestKind,
  type Outgoing,
} from "./replication.ts";

/** What recording needs: the object's SQL, so construction can record before there's a context. */
type Recording = Pick<Repo.Context, "sql">;

/** The first retry waits this long, doubling to RETRY_CAP_MS. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 10 * 60_000;

/** A destination still 404 after this many retries (about a day) is taken as gone. */
const GIVE_UP_ATTEMPTS = 160;

/**
 * Items one log row may stand for: a row's seq × SLOTS + its place is each one's stream seq. notify's
 * caps keep a row's recipients well under it; past it, the rest are dropped loudly.
 */
const SLOTS = 1024;

/** No limit on the log rows read: where what's left is short (a restore's empty repository), or a test. */
const EVERY_ROW = 1_000_000;

/** Log rows one fan-out step reads at most. */
const FANOUT_ROWS = 32;

/**
 * Destination objects one step calls at most, once each (one subrequest a call, and one more for a
 * transfer's old Tenant at its older epoch): a step stops at the item that would reach one more, and
 * the next step goes on from it.
 */
const FANOUT_DESTS = 20;

/** The fan-out's queued message: one per repository while it waits (the queue coalesces it). */
interface FanoutMessage {
  readonly type: "replication/fanout";
}

/** A destination behind: one retry per destination object while it waits. */
interface RetryMessage {
  readonly type: "replication/retry";
  readonly dest: string;
}

/**
 * Where a put goes: the payer's Tenant as of the put, a Tenant named (a transfer's old payer), or
 * a principal's Inbox by account.
 */
type PutTo = "tenant" | EventsSql.Payer | number;

/**
 * One thing a log row sends: an item for one destination, or (the Tenant's facts, a pull's review
 * entry, put outside an event) what to read when it's sent, so the Tenant gets them as they stand
 * then.
 */
type Send =
  | { readonly to: PutTo; readonly item: Body }
  | { readonly to: "tenant"; readonly read: "facts" }
  | { readonly to: "tenant"; readonly read: "review"; readonly number: number };

/**
 * The fan-out's queued work wakes it; it reads the log for what to do. Foreground: it's how everyone
 * else sees a write, so it goes first in the alarm, before the rest of the write's work has spent the
 * budget its cost needs.
 */
function ensureFanout(context: Recording, scheduled?: number): void {
  const message: FanoutMessage = { type: "replication/fanout" };
  QueueSql.ensure(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    ...(scheduled === undefined ? {} : { scheduled }),
  });
}

/**
 * Whether the repository keeps a stream to its payer's Tenant: every one but a wiki (wiki/wiki.ts),
 * which the Tenant doesn't list, and whose roles are its parent's row's. Its edits reach the
 * Tenant's feed through its parent, when that lands.
 */
const streams = (repo: Repo.Val): boolean => repo.wikiOf === null;

/**
 * What `event` (at its seq, written now) sends, worked out in its write's transaction against `repo`
 * as the write left it: the payer's Tenant's items, and each recipient's notification. A repository
 * leaving a Tenant (a transfer from `before`, a purge) sends that Tenant its removal, with the cause
 * now. Saved work (a stopped agent's ended/ branch) tells no one, and a wiki's own log neither its
 * Tenant nor anyone: what its edits tell is its parent's.
 */
function sendsOf(
  context: Recording,
  repo: Repo.Val,
  event: Events.Val,
  before: EventsSql.Payer | undefined,
): Send[] {
  const { sql } = context;
  const sends: Send[] = [];
  if (!streams(repo)) return sends;
  const removed = (
    why: "repository-transferred" | "repository-purged",
  ): Outgoing => ({
    type: "repo/removed",
    repoId: repo.repoId,
    why,
    cause: AuditSql.currentCause(sql),
  });
  if (
    event.type === "repo.transferred" &&
    before !== undefined &&
    (before.tenantId !== repo.tenantId || before.epoch !== repo.generation)
  )
    sends.push({ to: before, item: removed("repository-transferred") });
  if (event.type === "repo.purged")
    sends.push({ to: "tenant", item: removed("repository-purged") });
  for (const item of translate(sql, repo, event))
    sends.push({ to: "tenant", item });
  if (savedWork(event)) return sends;
  NotifyRecord.record({ sql, entity: repo }, event, {
    put(dest, item) {
      const to = inboxAccount(dest);
      // Only an account has an inbox: NOBODY (0) and githost's bots (JOB_ID, MODS_ID) are told nothing.
      if (to > 0) sends.push({ to, item });
    },
  });
  return sends;
}

/**
 * An event was appended to the log, in the caller's transaction: the fan-out is queued, if it isn't.
 * Its cost to the writer: at most the one message, and nothing when one waits.
 */
function recorded(context: Recording): void {
  ensureFanout(context);
}

/**
 * Put `sends` on the log for the fan-out, as one row, in the caller's transaction: a wiki's only to
 * Inboxes (streams).
 */
function put(
  context: Recording,
  sends: Send | readonly Send[],
  now: number,
): void {
  const asked: readonly Send[] = Array.isArray(sends)
    ? (sends as readonly Send[])
    : [sends as Send];
  if (asked.length === 0) return;
  const repo = RepoSql.select(context.sql);
  if (repo === undefined) return;
  const all = streams(repo)
    ? asked
    : asked.filter((s) => typeof s.to === "number");
  if (all.length === 0) return;
  EventsSql.appendPut(context.sql, all, now, payerOf(repo));
  ensureFanout(context);
}

/**
 * An outbox whose puts go on the log as one row when `fn` returns: for a page of recipients told
 * outside an event (notify's later pages), so the page is one row, not one per recipient.
 */
function batched<T>(
  context: Recording,
  now: number,
  fn: (outbox: Notify.Outbox) => T,
): T {
  const sends: Send[] = [];
  const out = fn({
    put(dest, item) {
      const to = inboxAccount(dest);
      if (to > 0) sends.push({ to, item });
    },
  });
  put(context, sends, now);
  return out;
}

/** The payer a write is under: the repository's Tenant at its transfer generation. */
function payerOf(repo: Repo.Val): EventsSql.Payer {
  return { tenantId: repo.tenantId, epoch: repo.generation };
}

/**
 * A push took back tags that get no event (pushFanout's `quiet`): tell the payer's Tenant, in the
 * caller's transaction, so its feed stops naming what they pointed at.
 */
function recordTagsReplaced(
  context: Recording,
  repo: Repo.Val,
  now: number,
): void {
  put(
    context,
    { to: "tenant", item: { type: "repo/tags-replaced", repoId: repo.repoId } },
    now,
  );
}

/**
 * The outbox notify (and watches, decisions, overlaps, hooks) put on: each `inbox:<accountId>` is
 * that principal's Inbox. Each put is a log row, sent by the fan-out in its order.
 */
function inboxOutbox(
  context: Recording,
  _repo: Repo.Val,
  now: number,
): Notify.Outbox {
  return {
    put(dest, item) {
      const accountId = inboxAccount(dest);
      // Only an account has an inbox: NOBODY (0) and githost's bots (JOB_ID, MODS_ID) are told nothing.
      if (accountId <= 0) return;
      put(context, { to: accountId, item }, now);
    },
  };
}

/** The account of an outbox's `inbox:<accountId>`; throws on anything else (a bug). */
function inboxAccount(dest: string): number {
  const accountId = Number(dest.slice("inbox:".length));
  if (!dest.startsWith("inbox:") || !Number.isSafeInteger(accountId))
    throw new Error("notify put to an unknown destination: " + dest);
  return accountId;
}

/**
 * Record the repository's facts for the payer's Tenant, in the caller's transaction, with no event:
 * the ref-write door's (RefsOps.apply), so every writer's moved refs reach the row (its last push,
 * refs and pushed order), the merge queue's own branches too. Read when sent, so a page of pushes
 * sends them once.
 */
function recordFacts(context: Recording, now: number): void {
  put(context, { to: "tenant", read: "facts" }, now);
}

/** Whether the default branch passes changed (DefaultChecksOps), in the caller's transaction, with no event. */
function recordChecks(
  context: Recording,
  value: DefaultChecks.Val,
  now: number,
): void {
  const repo = RepoSql.select(context.sql);
  if (repo === undefined) return;
  put(
    context,
    {
      to: "tenant",
      item: { type: "repo/checks", repoId: repo.repoId, checks: value },
    },
    now,
  );
}

/**
 * The agent that made this repository and its chain, sent right behind its `repo/created` in the
 * transaction that constructs it: the Tenant makes the maker admin as it lists it, when it's an agent
 * of the owner's (its chain reaches it through the maker, not by a role of its own). Apart from the
 * event, whose payload the repository's readers see.
 */
function recordMakers(
  context: Recording,
  repo: Repo.Val,
  makers: readonly number[],
  now: number,
): void {
  if (makers.length === 0) return;
  put(
    context,
    {
      to: "tenant",
      item: {
        type: "repo/made",
        repoId: repo.repoId,
        makers,
        cause: AuditSql.currentCause(context.sql),
      },
    },
    now,
  );
}

/**
 * Pull `number`'s entry, sent outside an event: a merge queue step changes where it stands without
 * one. Read when sent, as it stands then.
 */
function recordReview(context: Recording, number: number, now: number): void {
  put(context, { to: "tenant", read: "review", number }, now);
}

/**
 * Pages of the repository's wiki as its wiki handed them over (program#442): each as it stands, or
 * gone, after whatever the repository recorded before. A put a page, so each log row holds one page's
 * text (at most Ingest.SEARCH_TEXT characters). At most Wiki.MAX_SHARED a call.
 */
function recordWikiPages(
  context: Recording,
  pages: readonly Wiki.SharedPage[],
  now: number,
): void {
  const repo = RepoSql.select(context.sql);
  if (repo === undefined) return;
  const { repoId } = repo;
  for (const { path, page } of pages)
    put(
      context,
      {
        to: "tenant",
        item:
          page === null
            ? { type: "wiki/page-removed", repoId, path }
            : { type: "wiki/page", repoId, path, ...page },
      },
      now,
    );
}

/** Whether `event` is a push to saved work, an ended/ branch (refs.ts isEnded). Pure. */
function savedWork(event: Events.Def): boolean {
  const { ref } = event.payload;
  return (
    event.type === "refs.pushed" && typeof ref === "string" && isEnded(ref)
  );
}

/** One destination object's part of a step: its items in seq order, each with its epoch. */
interface Part {
  readonly kind: DestKind;
  readonly id: number;
  readonly items: ReplicationSql.HeldItem[];
  bytes: number;
}

/** A destination object's key: `tenant:12`, `inbox:44`. */
const destOf = (kind: DestKind, id: number): string => kind + ":" + String(id);

/** What the fan-out read of the log so far, by destination object, in order. */
class Gather {
  readonly parts = new Map<string, Part>();

  /** The last item's seq taken. */
  through = 0;
  /** Set when an item didn't fit: the step ends before it. */
  stopped = false;

  /** Take `item` for its destination, unless it doesn't fit this step: then it stops. */
  add(item: Item): void {
    if (this.stopped) return;
    const dest = destOf(item.kind, item.id);
    const json = JSON.stringify(item.body);
    let part = this.parts.get(dest);
    if (
      part === undefined
        ? this.parts.size >= FANOUT_DESTS
        : part.items.length >= MAX_DELIVER_EVENTS ||
          part.bytes + json.length > MAX_DELIVER_BYTES
    ) {
      this.stopped = this.through > 0;
      if (this.stopped) return;
    }
    if (part === undefined) {
      part = { kind: item.kind, id: item.id, items: [], bytes: 0 };
      this.parts.set(dest, part);
    }
    part.items.push({ seq: item.seq, epoch: item.epoch, item: json });
    part.bytes += json.length;
    this.through = item.seq;
  }
}

/** One item a log row stands for, for one destination object. */
interface Item {
  readonly kind: DestKind;
  readonly id: number;
  readonly epoch: number;
  readonly seq: number;
  readonly body: object;
}

/**
 * What one log row stands for, in order, against `repo` as it is now: the Tenant's part and each
 * recipient's.
 */
function itemsOf(
  context: Repo.Context,
  repo: Repo.Val,
  row: EventsSql.LoggedEvent,
): Item[] {
  const { sql } = context;
  const items: Item[] = [];
  const push = (kind: DestKind, id: number, epoch: number, body: object) => {
    if (items.length >= SLOTS) {
      console.error(
        "replication: row " +
          String(row.seq) +
          " stands for more than SLOTS items; the rest are dropped",
      );
      return;
    }
    items.push({ kind, id, epoch, seq: row.seq * SLOTS + items.length, body });
  };
  const toTenant = (body: Outgoing, payer = row.payer): void => {
    push("tenant", payer.tenantId, payer.epoch, { ...body, at: row.at });
  };
  const toInbox = (accountId: number, item: Notify.OutboxItem): void => {
    if (accountId > 0) push("inbox", accountId, row.payer.epoch, item);
  };
  for (const v of row.sends) {
    const p = v as Send;
    if (typeof p.to === "number") toInbox(p.to, p.item as Notify.OutboxItem);
    else if (typeof p.to === "object") toTenant(p.item as Outgoing, p.to);
    else if ("item" in p) toTenant(p.item as Outgoing);
    else if (p.read === "facts") toTenant(facts(sql, repo));
    else toTenant(review(sql, repo.repoId, p.number, NONE_ADDED));
  }
  return items;
}

/** How one call to a destination went. */
type Sent =
  | { readonly ok: true; readonly acked: number }
  | { readonly ok: false; readonly gone: boolean; readonly status: number };

/** Send `items` (one epoch's, in order) to their destination object: one subrequest. */
async function send(
  context: Repo.Context,
  kind: DestKind,
  id: number,
  items: readonly ReplicationSql.HeldItem[],
  attempt: number,
): Promise<Sent> {
  const epoch = items[0]?.epoch ?? 0;
  const stream = { kind: "repo", id: context.entity.repoId, epoch } as const;
  const events = items.flatMap((i) => {
    const v: unknown = { ...(JSON.parse(i.item) as object), seq: i.seq };
    const e = kind === "tenant" ? parseEvent(v) : inboxEvent(v);
    // One an earlier version wrote and this one no longer has: skipped loudly. A destination takes a
    // stream with gaps, so what follows it arrives.
    if (e === null)
      console.error("replication: an unreadable item", kind, id, i.seq);
    return e === null ? [] : [e];
  });
  const last = items.at(-1)?.seq ?? 0;
  if (events.length === 0) return { ok: true, acked: last };
  try {
    const answer =
      kind === "tenant"
        ? await context.ports.tenant.deliver(id, {
            stream,
            events: events as Ingest.StreamEvent[],
          })
        : await context.ports.inbox.deliver(id, {
            stream,
            events: events as Stream.Event[],
          });
    if ("resendFrom" in answer) {
      console.error(
        "replication: " +
          destOf(kind, id) +
          " asks to resend from " +
          String(answer.resendFrom) +
          "; held and retried",
      );
      return { ok: false, gone: false, status: 409 };
    }
    if (answer.refused.length > 0)
      console.error(
        "replication: " + destOf(kind, id) + " refused",
        answer.refused,
      );
    return { ok: true, acked: last };
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 0;
    const gone =
      status === 410 || (status === 404 && attempt >= GIVE_UP_ATTEMPTS);
    if (gone)
      console.error(
        "replication: " +
          destOf(kind, id) +
          " epoch " +
          String(epoch) +
          " is gone (" +
          String(status) +
          (status === 404 ? ", after " + String(attempt) + " retries" : "") +
          "): its " +
          String(items.length) +
          " items are dropped",
      );
    else if (status === 404)
      console.warn(
        "replication: " + destOf(kind, id) + " isn't there yet: retried",
      );
    else
      console.error(
        "replication: delivery to " +
          destOf(kind, id) +
          " failed: " +
          errorText(error),
      );
    return { ok: false, gone, status };
  }
}

/** The runs of one epoch in `items`, in order. */
function byEpoch(
  items: readonly ReplicationSql.HeldItem[],
): ReplicationSql.HeldItem[][] {
  const runs: ReplicationSql.HeldItem[][] = [];
  for (const i of items) {
    const run = runs.at(-1);
    if (run !== undefined && run[0]?.epoch === i.epoch) run.push(i);
    else runs.push([i]);
  }
  return runs;
}

/**
 * Send a destination's part, epoch by epoch in order; what wasn't taken, to hold. An epoch the
 * destination has moved past (410) is dropped and the next one goes on.
 */
async function sendPart(
  context: Repo.Context,
  part: Part,
): Promise<readonly ReplicationSql.HeldItem[]> {
  const runs = byEpoch(part.items);
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r] ?? [];
    const sent = await send(context, part.kind, part.id, run, 0);
    if (sent.ok || sent.gone) continue;
    return runs.slice(r).flat();
  }
  return [];
}

/** When a destination behind `attempt` failures in a row is next tried. */
const retryAt = (now: number, attempt: number): number =>
  now + Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS);

/** Hold `items` for `dest` and mark it behind, queueing its retry: in the caller's transaction. */
function holdBehind(
  context: Repo.Context,
  dest: string,
  part: Pick<Part, "kind" | "id">,
  items: readonly ReplicationSql.HeldItem[],
  now: number,
): void {
  ReplicationSql.hold(context.sql, dest, items);
  const attempt = ReplicationSql.markBehind(
    context.sql,
    dest,
    part.kind,
    part.id,
  );
  const message: RetryMessage = { type: "replication/retry", dest };
  QueueSql.replace(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: retryAt(now, attempt),
  });
}

/**
 * One step of the fan-out: a page of the log past the cursor, each destination's part sent once
 * (or held, for one behind), and the cursor moved past the page. Whether there's more.
 */
async function fanout(context: Repo.Context): Promise<"more" | "done"> {
  const { sql } = context;
  const done = ReplicationSql.selectFanoutDone(sql);
  // The row the cursor is in, unless it's gone through whole: then the next.
  const row0 = Math.floor(done / SLOTS);
  const after = done % SLOTS === SLOTS - 1 ? row0 : row0 - 1;
  const rows = EventsSql.logAfter(sql, after, FANOUT_ROWS + 1);
  const repo = RepoSql.select(sql);
  if (repo === undefined) return "done";
  const gather = new Gather();
  let lastRow = 0;
  // The page's reading (and notify's later pages it queues) in one transaction: a step that dies
  // before its cursor moves reads the same page again, and the queue coalesces what it queued.
  context.storage.transactionSync(() => {
    for (const row of rows.slice(0, FANOUT_ROWS)) {
      // A transfer starts a step of its own, so a step's parts are each of one epoch.
      if (row.type === "repo.transferred" && gather.through > 0) break;
      const items = itemsOf(context, repo, row);
      const rest = items.filter((i) => i.seq > done);
      for (const i of rest) gather.add(i);
      if (gather.stopped) break;
      // A row with nothing left to send is gone through too.
      gather.through = Math.max(gather.through, row.seq * SLOTS + SLOTS - 1);
      lastRow = row.seq;
    }
  });
  const through = gather.through;
  if (through <= done) return "done";
  const behind = ReplicationSql.selectBehindOf(sql, [...gather.parts.keys()]);
  const held = new Map<string, readonly ReplicationSql.HeldItem[]>();
  await Promise.all(
    [...gather.parts].map(async ([dest, part]) => {
      if (behind.has(dest)) held.set(dest, part.items);
      else {
        const left = await sendPart(context, part);
        if (left.length > 0) held.set(dest, left);
      }
    }),
  );
  const now = Date.now();
  // The log's end after the calls: a write during them asked for a fan-out this one may not run again
  // for, so whether more is left is read here, not from the page.
  let last = 0;
  context.storage.transactionSync(() => {
    last = EventsSql.lastSeq(sql);
    for (const [dest, items] of held) {
      const part = gather.parts.get(dest);
      if (part === undefined) continue;
      if (behind.has(dest)) ReplicationSql.hold(sql, dest, items);
      else holdBehind(context, dest, part, items, now);
    }
    ReplicationSql.setFanoutDone(sql, through);
    // Rows gone through whole: before the cursor's row, or the cursor's own row once it's whole.
    const whole = (n: number) => Math.floor((n + 1) / SLOTS) - 1;
    EventsSql.sent(sql, whole(done), whole(through));
  });
  return gather.stopped || lastRow < Math.max(last, rows.at(-1)?.seq ?? 0)
    ? "more"
    : "done";
}

/**
 * Hold everything the fan-out hasn't come to, and count the log as gone through: in the caller's
 * transaction, for a restore, which replaces the log and not what's owed from it. No calls: each
 * destination's retry sends it.
 */
function holdUnsent(context: Repo.Context, now: number): void {
  const { sql } = context;
  const repo = RepoSql.select(sql);
  if (repo === undefined) return;
  const done = ReplicationSql.selectFanoutDone(sql);
  const parts = new Map<string, Part>();
  const after = Math.floor(done / SLOTS) - 1;
  for (const row of EventsSql.logAfter(sql, after, EVERY_ROW))
    for (const i of itemsOf(context, repo, row)) {
      if (i.seq <= done) continue;
      const dest = destOf(i.kind, i.id);
      const part = parts.get(dest) ?? {
        kind: i.kind,
        id: i.id,
        items: [],
        bytes: 0,
      };
      part.items.push({
        seq: i.seq,
        epoch: i.epoch,
        item: JSON.stringify(i.body),
      });
      parts.set(dest, part);
    }
  const behind = ReplicationSql.selectBehindOf(sql, [...parts.keys()]);
  for (const [dest, part] of parts)
    if (behind.has(dest)) ReplicationSql.hold(sql, dest, part.items);
    else holdBehind(context, dest, part, part.items, now);
  ReplicationSql.setFanoutDone(sql, EventsSql.lastSeq(sql) * SLOTS + SLOTS - 1);
}

/** replication/fanout: one step, and the next queued if the log has more. */
async function fanoutQueued(context: Repo.Context): Promise<void> {
  if ((await fanout(context)) === "more") ensureFanout(context);
}

/** replication/retry: send what `dest` holds, a call at a time while it takes them. */
async function retryQueued(context: Repo.Context, dest: string): Promise<void> {
  const { sql } = context;
  const row = ReplicationSql.selectBehind(sql, dest);
  if (row === undefined) return;
  const items = ReplicationSql.selectHeld(sql, dest);
  if (items.length === 0) {
    ReplicationSql.tookThrough(sql, dest, 0);
    return;
  }
  const sent = await send(context, row.kind, row.id, items, row.attempt);
  const last = items.at(-1)?.seq ?? 0;
  const now = Date.now();
  context.storage.transactionSync(() => {
    if (sent.ok || (sent.gone && sent.status === 410)) {
      // Taken, or an epoch it has moved past: on to what's next.
      if (!ReplicationSql.tookThrough(sql, dest, last))
        QueueSql.replace(
          sql,
          { type: "replication/retry", dest } satisfies RetryMessage,
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: now,
          },
        );
      return;
    }
    if (sent.gone) {
      ReplicationSql.dropDest(sql, dest);
      return;
    }
    const attempt = ReplicationSql.markBehind(sql, dest, row.kind, row.id);
    QueueSql.replace(
      sql,
      { type: "replication/retry", dest } satisfies RetryMessage,
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: retryAt(now, attempt),
      },
    );
  });
}

/**
 * Fan out now, in the request: construction's, so the owner's Tenant learns the repository before
 * the create answers. A failure stays held, and retried.
 */
async function fanoutNow(context: Repo.Context): Promise<void> {
  if ((await fanout(context)) === "more") ensureFanout(context);
}

/** One item past the fan-out's cursor, as it would be sent: tests' view of the stream. */
interface Pending {
  /** `tenant:<tenantId>` or `inbox:<accountId>`. */
  readonly dest: string;
  readonly epoch: number;
  readonly seq: number;
  /** The item as sent, its seq included, as JSON. */
  readonly event: string;
}

/**
 * Everything not yet taken: what destinations behind hold, then what the log holds past the
 * fan-out's cursor, worked out as the fan-out would and rolled back (notify's later pages it would
 * queue included), so nothing is written. For tests, and for reading what's in flight.
 */
function pending(context: Repo.Context): Pending[] {
  const { sql } = context;
  const out: Pending[] = sql
    .exec<{ dest: string; seq: number; epoch: number; item: string }>(
      "SELECT dest, seq, epoch, item FROM stream_held ORDER BY seq",
    )
    .toArray()
    .map((r) => ({
      dest: r.dest,
      epoch: r.epoch,
      seq: r.seq,
      event: JSON.stringify({ ...(JSON.parse(r.item) as object), seq: r.seq }),
    }));
  const done = ReplicationSql.selectFanoutDone(sql);
  const repo = RepoSql.select(sql);
  if (repo === undefined) return out;
  const rolledBack = new Error("pending: rolled back");
  try {
    context.storage.transactionSync(() => {
      for (const row of EventsSql.logAfter(
        sql,
        Math.floor(done / SLOTS) - 1,
        EVERY_ROW,
      ))
        for (const i of itemsOf(context, repo, row))
          if (i.seq > done)
            out.push({
              dest: destOf(i.kind, i.id),
              epoch: i.epoch,
              seq: i.seq,
              event: JSON.stringify({ ...i.body, seq: i.seq }),
            });
      throw rolledBack;
    });
  } catch (error) {
    if (error !== rolledBack) throw error;
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** Count everything in flight as sent: the fan-out's cursor past the log's end, nothing held. For tests. */
function forgetPending(context: Repo.Context): void {
  const { sql } = context;
  sql.exec("DELETE FROM stream_held");
  sql.exec("DELETE FROM stream_behind");
  ReplicationSql.setFanoutDone(sql, EventsSql.lastSeq(sql) * SLOTS + SLOTS - 1);
}

/** Whether every destination has everything recorded for it: what the delete saga waits for. */
function drained(context: Repo.Context): boolean {
  const { sql } = context;
  return (
    ReplicationSql.selectFanoutDone(sql) >=
      EventsSql.lastSeq(sql) * SLOTS + SLOTS - 1 &&
    ReplicationSql.noneBehind(sql)
  );
}

/** An Inbox stream's item, read back: written from a Notify.OutboxItem, so it parses. */
function inboxEvent(v: unknown): Stream.Event | null {
  if (!isObject(v) || !isInt(v.seq) || !isInt(v.at)) return null;
  const { seq, at } = v;
  switch (v.type) {
    case "inbox/delivery": {
      if (!isObject(v.delivery)) return null;
      const delivery = deliveryOf(v.delivery);
      if (typeof delivery === "string") return null;
      return { seq, at, type: "inbox/delivery", delivery };
    }
    case "inbox/watch-put": {
      const w = v.watch;
      if (
        !isObject(w) ||
        !isInt(w.repoId) ||
        !isStr(w.watchId) ||
        (w.ref !== null && !isStr(w.ref)) ||
        !isStrs(w.paths)
      )
        return null;
      const once = onceOf(w.once);
      return {
        seq,
        at,
        type: "inbox/watch-put",
        watch: {
          repoId: w.repoId,
          watchId: w.watchId,
          ref: w.ref,
          paths: w.paths,
          ...(once === undefined ? {} : { once }),
        },
      };
    }
    case "inbox/watch-delete": {
      const w = v.watch;
      if (!isObject(w) || !isInt(w.repoId) || !isStr(w.watchId)) return null;
      return {
        seq,
        at,
        type: "inbox/watch-delete",
        watch: { repoId: w.repoId, watchId: w.watchId },
      };
    }
    case "inbox/subscription-put":
    case "inbox/subscription-delete":
      return isInt(v.repoId) && isInt(v.since)
        ? { seq, at, type: v.type, repoId: v.repoId, since: v.since }
        : null;
    case "inbox/decision": {
      const decision = decisionEntryOf(v.decision);
      if (typeof decision === "string") return null;
      return { seq, at, type: "inbox/decision", decision };
    }
    default:
      return null;
  }
}

export type { FanoutMessage, Pending, Send, Recording, RetryMessage };
export {
  SLOTS,
  batched,
  drained,
  fanout,
  fanoutNow,
  fanoutQueued,
  forgetPending,
  holdUnsent,
  inboxOutbox,
  pending,
  recordChecks,
  recordFacts,
  recordMakers,
  recordReview,
  recordTagsReplaced,
  recordWikiPages,
  recorded,
  retryQueued,
  savedWork,
  sendsOf,
};
