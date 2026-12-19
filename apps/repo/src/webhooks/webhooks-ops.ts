// The webhooks aspect's work. Writes check what main's hooks/api.ts and store.ts checked (an http(s)
// URL to a public address or name, json or form, a secret of at most MAX_SECRET characters, at most
// MAX_EVENTS event names, at most MAX_HOOKS hooks), each in one transaction with its event. A
// delivery goes out through githost-hook-deliveries: an event's fan-out (webhooks/fanout, one
// sendBatch for every hook it goes to), a ping, or a redelivery, each one send. The consumer asks
// `prepare` for the signed request and reports what it saw to `record`.
import * as ActsSql from "../acts/acts-sql.ts";
import {
  deliveryGuid,
  deliveryRequest,
  pingBody,
  webhookEvents,
  type EventFacts,
  type HookFacts,
  type SubjectKind,
  type WebhookEvent,
} from "@githost/github-shapes/webhooks";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as AuditActs from "../audit/audit-acts.ts";
import * as RecordEvent from "../events/record.ts";
import * as EventsSql from "../events/events-sql.ts";
import type * as Events from "../events/events.ts";
import type * as Issues from "../issues/issues.ts";
import type * as Repo from "../repo/repo.ts";
import * as Webhooks from "./webhooks.ts";
import {
  EVENT_NAME,
  MAX_EVENTS,
  MAX_HOOKS,
  MAX_SECRET,
  MAX_URL,
} from "./webhooks.ts";
import type * as WebhooksActor from "./webhooks-actor.ts";
import { eventBody, withNames } from "./webhooks-body.ts";
import { openSecret, sealSecret } from "./webhooks-seal.ts";
import * as WebhooksSql from "./webhooks-sql.ts";
import { targetRefusal } from "./webhooks-target.ts";

const invalid = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** A list of event names: each matching EVENT_NAME, duplicates dropped. */
function eventNames(list: readonly string[], field: string): string[] {
  if (!list.every((e) => EVENT_NAME.test(e)))
    invalid(field + ": each event is 1 to 64 of a-z, _ and *");
  return [...new Set(list)];
}

/** What `write` sets `prev` to (a new hook when undefined), checked; the secret sealed. */
async function resolve(
  access: Repo.ContextAccess,
  prev: WebhooksSql.StoredHook | undefined,
  write: Webhooks.Write,
): Promise<WebhooksSql.HookFields> {
  const url = write.url ?? prev?.val.config.url;
  if (url === undefined) return invalid("config.url is required");
  if (url.length > MAX_URL)
    invalid("config.url is longer than " + String(MAX_URL) + " characters");
  const refused = targetRefusal(url);
  if (refused !== null) invalid("config.url " + refused);
  let events =
    write.events === undefined
      ? [...(prev?.val.events ?? ["push"])]
      : eventNames(write.events, "events");
  if (write.addEvents !== undefined)
    events = [
      ...new Set([...events, ...eventNames(write.addEvents, "add_events")]),
    ];
  if (write.removeEvents !== undefined) {
    const gone = new Set(eventNames(write.removeEvents, "remove_events"));
    events = events.filter((e) => !gone.has(e));
  }
  if (events.length > MAX_EVENTS)
    invalid("at most " + String(MAX_EVENTS) + " events");
  let sealedSecret = prev?.sealedSecret ?? null;
  if (write.secret !== undefined) {
    if (write.secret === null || write.secret === "") sealedSecret = null;
    else if (write.secret.length > MAX_SECRET)
      invalid(
        "config.secret is longer than " + String(MAX_SECRET) + " characters",
      );
    else
      sealedSecret = await sealSecret(
        access.context.env.DATA_KEYS,
        access.context.entity.repoId,
        write.secret,
      );
  }
  return {
    active: write.active ?? prev?.val.active ?? true,
    events,
    url,
    contentType: write.contentType ?? prev?.val.config.contentType ?? "json",
    insecureSsl: write.insecureSsl ?? prev?.val.config.insecureSsl ?? false,
    sealedSecret,
  };
}

function record(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  type: "webhooks.created" | "webhooks.edited" | "webhooks.deleted",
  webhookId: number,
  now: Repo.Millis,
): void {
  RecordEvent.event(
    access.context,
    {
      type,
      actor: acting.actor,
      subject: { kind: "webhook", id: String(webhookId) },
      payload: { hook_id: webhookId },
    },
    now,
    { act: ActsSql.put(access.context.sql, acting.act) },
  );
}

/** Write the change to `webhookId` in the audit log: `before` it, and as it is now. */
function audit(
  context: Repo.Context,
  webhookId: number,
  before: Webhooks.Val | undefined,
): void {
  const { repoId } = context.entity;
  const after = WebhooksSql.select(context.sql, repoId, webhookId)?.val;
  AuditSql.entry(context.sql, {
    what: "webhook",
    who: null,
    on: { kind: "repository", id: repoId },
    before: WebhooksSql.audited(before),
    after: WebhooksSql.audited(after),
  });
}

function stored(access: Repo.ContextAccess, webhookId: number): Webhooks.Val {
  return (
    WebhooksSql.select(
      access.context.sql,
      access.context.entity.repoId,
      webhookId,
    )?.val ?? notFound()
  );
}

/** POST /webhooks: a new hook (at most MAX_HOOKS), pinged when active, as GitHub does. 1 send. */
async function createHook(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  write: Webhooks.Write,
  now: Repo.Millis,
): Promise<Webhooks.Val> {
  const fields = await resolve(access, undefined, write);
  const { context } = access;
  const hook = AuditActs.byCaller(access, { now }, () => {
    if (WebhooksSql.count(context.sql) >= MAX_HOOKS)
      invalid("a repository has at most " + String(MAX_HOOKS) + " webhooks");
    const id = WebhooksSql.insert(context.sql, fields, now);
    audit(context, id, undefined);
    record(access, acting, "webhooks.created", id, now);
    return stored(access, id);
  });
  if (hook.active) await ping(access, hook);
  return hook;
}

/** PATCH /webhooks/:id. The transaction re-reads the hook its checks read. */
async function updateHook(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  webhookId: number,
  write: Webhooks.Write,
  now: Repo.Millis,
): Promise<Webhooks.Val> {
  const { context } = access;
  const { repoId } = context.entity;
  const before =
    WebhooksSql.select(context.sql, repoId, webhookId) ?? notFound();
  const fields = await resolve(access, before, write);
  return AuditActs.byCaller(access, { now }, () => {
    const current = WebhooksSql.select(context.sql, repoId, webhookId);
    // Deleted or changed meanwhile: a 404, or a 409 to read it again.
    if (current === undefined) return notFound();
    if (current.val.version !== before.val.version)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: "the webhook changed while this write was checked",
      });
    WebhooksSql.update(context.sql, webhookId, fields, now);
    audit(context, webhookId, current.val);
    record(access, acting, "webhooks.edited", webhookId, now);
    return stored(access, webhookId);
  });
}

/** DELETE /webhooks/:id: the hook and its log. */
function deleteHook(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  webhookId: number,
  now: Repo.Millis,
): void {
  const { context } = access;
  AuditActs.byCaller(access, { now }, () => {
    const { repoId } = context.entity;
    const before = WebhooksSql.select(context.sql, repoId, webhookId)?.val;
    if (!WebhooksSql.remove(context.sql, webhookId)) notFound();
    audit(context, webhookId, before);
    record(access, acting, "webhooks.deleted", webhookId, now);
  });
}

/** Count a ping or a redelivery the hook's admin asked for; past the hour's ASKS_PER_HOUR, a 429. */
function ask(access: Repo.ContextAccess, webhookId: number): void {
  const { context } = access;
  const now = Date.now();
  if (
    context.storage.transactionSync(() =>
      WebhooksSql.takeAsk(context.sql, webhookId, now),
    )
  )
    return;
  throw new HttpError({
    status: 429,
    type: "rate-limited",
    message:
      "a webhook takes at most " +
      String(Webhooks.ASKS_PER_HOUR) +
      " pings and redeliveries an hour; this one has had them, so try again within the hour",
    retryAfter: 3600,
  });
}

/** POST /webhooks/:id/pings, and a new hook's ping: 1 send. Counted against the hook's hour. */
async function ping(
  access: Repo.ContextAccess,
  hook: Webhooks.Val,
): Promise<void> {
  ask(access, hook.webhookId);
  await access.context.ports.webhooks.send([
    {
      repoId: hook.repoId,
      webhookId: hook.webhookId,
      event: "ping",
      action: null,
      eventSeq: null,
      guid: crypto.randomUUID(),
      redeliver: null,
    },
  ]);
}

/** The event `seq`, if the log still has it. */
function eventAt(
  access: Pick<Repo.ContextAccess, "context">,
  seq: number,
): Events.Val | null {
  const [ev] = EventsSql.selectAfter(access.context.sql, seq - 1, 1);
  return ev !== undefined && ev.seq === seq ? ev : null;
}

/** A delivery with whether it can be sent again: its body whole, or its event still in the log. */
function delivery(
  access: Repo.ContextAccess,
  webhookId: number,
  deliveryId: number,
  now: Repo.Millis,
): Webhooks.DeliveryVal {
  const d =
    WebhooksSql.selectDelivery(
      access.context.sql,
      access.context.entity.repoId,
      webhookId,
      deliveryId,
      now,
    ) ?? notFound();
  return {
    ...d,
    redeliverable:
      d.request.cut === null ||
      (d.eventSeq !== null && eventAt(access, d.eventSeq) !== null),
  };
}

/**
 * POST /webhooks/:id/deliveries/:delivery_id/attempts: send it again, under its guid. 422 when its
 * body was cut and its event has gone (main's api.ts:349). 1 send.
 */
async function redeliver(
  access: Repo.ContextAccess,
  webhookId: number,
  deliveryId: number,
  now: Repo.Millis,
): Promise<void> {
  stored(access, webhookId);
  const d = delivery(access, webhookId, deliveryId, now);
  if (!d.redeliverable)
    invalid(
      "this delivery's payload was longer than the 65,536 characters stored, and its event is no longer kept",
    );
  ask(access, webhookId);
  await access.context.ports.webhooks.send([
    {
      repoId: d.repoId,
      webhookId,
      event: d.event,
      action: d.action,
      eventSeq: d.eventSeq,
      guid: d.guid,
      redeliver: d.deliveryId,
    },
  ]);
}

/** Repo's subject kinds GitHub has webhook events for; the rest send none. */
const DELIVERED_KINDS: ReadonlySet<string> = new Set<SubjectKind>([
  "repo",
  "ref",
  "issue",
  "issue-comment",
  "pull",
  "review",
  "review-comment",
  "release",
  "run",
  "job",
  "suite",
  "check",
  "status",
  "label",
  "milestone",
  "protection",
  "member",
  "commit",
  "budget",
]);

function isDeliveredKind(kind: Events.SubjectKind): kind is SubjectKind {
  return DELIVERED_KINDS.has(kind);
}

/** GitHub's events for one of Repo's: none for a kind GitHub has none for, or a review ref's push. */
function githubEvents(ev: Events.Def): readonly WebhookEvent[] {
  const kind = ev.subject.kind;
  if (!isDeliveredKind(kind)) return [];
  const ref = ev.payload["ref"];
  // A pull's review refs are githost's own, never a branch anyone subscribes to (main's deliver.ts).
  if (typeof ref === "string" && ref.startsWith("refs/reviews/")) return [];
  return webhookEvents({
    type: ev.type,
    subject: { kind, id: ev.subject.id },
    payload: ev.payload,
  });
}

const subscribed = (events: readonly string[], event: string): boolean =>
  events.includes("*") || events.includes(event);

/**
 * Called by RecordEvent inside the write's transaction: when an active hook subscribes to one of
 * the event's GitHub events, queue webhooks/fanout for it. Local SQL only (at most MAX_HOOKS rows).
 */
function recorded(
  context: Pick<Repo.Context, "sql">,
  seq: number,
  ev: Events.Def,
  now: Repo.Millis,
): void {
  const events = githubEvents(ev);
  if (events.length === 0) return;
  const hooks = WebhooksSql.list(context.sql, 0).filter((h) => h.val.active);
  if (!events.some((w) => hooks.some((h) => subscribed(h.val.events, w.event))))
    return;
  const message: WebhooksActor.FanoutMessage = { type: "webhooks/fanout", seq };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/**
 * webhooks/fanout: one delivery per (GitHub event, active hook subscribed to it), as one send. At
 * most MAX_HOOKS hooks times the 3 events one Repo event maps to: within the send's 100.
 */
async function fanout(access: Repo.ContextAccess, seq: number): Promise<void> {
  const ev = eventAt(access, seq);
  if (ev === null) return;
  const { repoId } = access.context.entity;
  const hooks = WebhooksSql.list(access.context.sql, repoId).filter(
    (h) => h.val.active,
  );
  const messages: Webhooks.DeliveryMessage[] = [];
  const events = githubEvents(ev);
  for (const w of events) {
    // Two actions of one event (a rename that also changes who can see it) are two deliveries.
    const first = events.find((x) => x.event === w.event) === w;
    for (const h of hooks)
      if (subscribed(h.val.events, w.event))
        messages.push({
          repoId,
          webhookId: h.val.webhookId,
          event: w.event,
          action: w.action,
          eventSeq: seq,
          guid: await deliveryGuid(
            "r" +
              String(repoId) +
              "/" +
              String(seq) +
              "/" +
              w.event +
              (first ? "" : "/" + String(w.action)),
            h.val.webhookId,
          ),
          redeliver: null,
        });
  }
  await access.context.ports.webhooks.send(messages);
}

/** What prepare answers: the request to send, or a refusal to record without sending. */
type Prepared =
  | ({ readonly kind: "send" } & Webhooks.PreparedDelivery)
  | {
      readonly kind: "refused";
      readonly status: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly payload: string;
    };

/**
 * POST /webhooks/:id/prepare, for the delivery consumer: the request, built and signed here so the
 * secret never leaves the Domain. Null when there's nothing to send: the hook is gone or inactive
 * (a ping still goes), or the event or the delivery redelivered has gone. At most 3 subrequests,
 * the body's reads (webhooks-body.ts): 1 names everyone in it; a push reads its commits in 1 or 2
 * more, and a run, a suite or a status its commit in 1, or 2 when
 * a fork's pull is at it.
 */
async function prepare(
  access: Repo.ContextAccess,
  m: Webhooks.DeliveryMessage,
  now: Repo.Millis,
): Promise<Prepared | null> {
  const { context } = access;
  const repo = context.entity;
  const hook = WebhooksSql.select(context.sql, repo.repoId, m.webhookId);
  if (hook === undefined || (!hook.val.active && m.event !== "ping"))
    return null;
  let json: string | null = null;
  let ev: Events.Val | null = null;
  if (m.redeliver !== null) {
    const d = WebhooksSql.selectDelivery(
      context.sql,
      repo.repoId,
      m.webhookId,
      m.redeliver,
      now,
    );
    if (d === undefined) return null;
    if (d.request.cut === null) json = d.request.payload;
  }
  if (json === null && m.event !== "ping") {
    ev = m.eventSeq === null ? null : eventAt(access, m.eventSeq);
    if (ev === null) return null;
  }
  if (json === null) {
    json = JSON.stringify(
      ev === null
        ? await withNames(context, (s) =>
            pingBody(s, hookFacts(hook.val), repo),
          )
        : await eventBody(access, ev, eventFacts(ev), {
            event: m.event,
            action: m.action,
          }),
    );
  }
  let secret: string | undefined;
  if (hook.sealedSecret !== null) {
    const opened = await openSecret(
      context.env.DATA_KEYS,
      repo.repoId,
      hook.sealedSecret,
    );
    // Never sent unsigned: a secret no key opens is refused, and recorded as such.
    if (opened === null)
      return {
        kind: "refused",
        status: "refused: the hook's secret can't be read",
        headers: {},
        payload: json,
      };
    secret = opened;
  }
  const request = await deliveryRequest(
    {
      event: m.event,
      guid: m.guid,
      hookId: m.webhookId,
      repoId: repo.repoId,
      contentType: hook.val.config.contentType,
    },
    json,
    secret,
  );
  return {
    kind: "send",
    url: hook.val.config.url,
    headers: request.headers,
    body: request.body,
    payload: json,
  };
}

/** The event as github-shapes reads it: a kind GitHub has no event for reads as the repository's. */
function eventFacts(ev: Events.Val): EventFacts {
  const kind = ev.subject.kind;
  return {
    type: ev.type,
    actor: ev.actor,
    subject: { kind: isDeliveredKind(kind) ? kind : "repo", id: ev.subject.id },
    payload: ev.payload,
  };
}

function hookFacts(h: Webhooks.Val): HookFacts {
  return {
    webhookId: h.webhookId,
    name: h.name,
    active: h.active,
    events: h.events,
    config: h.config,
    lastResponse: h.lastResponse,
    createdAt: h.createdAt,
    updatedAt: h.updatedAt,
  };
}

/** POST /webhooks/:id/deliveries: record what the consumer saw. Null when the hook is gone. */
function recordDelivery(
  access: Repo.ContextAccess,
  r: Webhooks.DeliveryResult,
  now: Repo.Millis,
): number | null {
  const { context } = access;
  return context.storage.transactionSync(() =>
    WebhooksSql.select(
      context.sql,
      context.entity.repoId,
      r.message.webhookId,
    ) === undefined
      ? null
      : WebhooksSql.insertDelivery(context.sql, r, now),
  );
}

export type { Prepared };
export {
  createHook,
  updateHook,
  deleteHook,
  ping,
  delivery,
  redeliver,
  recorded,
  fanout,
  prepare,
  recordDelivery,
  eventFacts,
  githubEvents,
  eventAt,
};
