// The webhooks tables: hooks, at most MAX_HOOKS, and their delivery log, newest first, at most
// KEEP_DELIVERIES per hook and none older than DELIVERY_KEEP_MS (pruned as each delivery is
// recorded, and never shown once past it). Every statement reads or writes a bounded set of rows.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/webhooks/0001-webhooks.sql";
import migration0002 from "../../migrations/webhooks/0002-hook-limits.sql";
import type * as Repo from "../repo/repo.ts";
import type * as Webhooks from "./webhooks.ts";
import {
  ASKS_PER_HOUR,
  DELIVERY_KEEP_MS,
  FAILING_FOR_MS,
  KEEP_DELIVERIES,
  OFF_AFTER_FAILURES,
  MAX_HOOKS,
  MAX_STORED_BODY,
} from "./webhooks.ts";

const webhooksMigrations: readonly Migration[] = [
  { aspect: "webhooks", version: 1, name: "webhooks", sql: migration0001 },
  { aspect: "webhooks", version: 2, name: "hook-limits", sql: migration0002 },
  { aspect: "webhooks", version: 3, name: "audit", run: auditStanding },
];

type WebhookRow = {
  readonly webhookId: number;
  readonly active: number;
  readonly events: string;
  readonly url: string;
  readonly contentType: string;
  readonly insecureSsl: number;
  readonly secret: string | null;
  readonly lastCode: number | null;
  readonly lastStatus: string;
  readonly lastMessage: string | null;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const HOOK_COLUMNS =
  "webhook_id AS webhookId, active, events, url, content_type AS contentType, insecure_ssl AS insecureSsl, " +
  "secret, last_code AS lastCode, last_status AS lastStatus, last_message AS lastMessage, version, " +
  "created_at AS createdAt, updated_at AS updatedAt";

/** A stored hook: its value, and its sealed secret (null: none). */
interface StoredHook {
  readonly val: Webhooks.Val;
  readonly sealedSecret: string | null;
}

function strings(text: string): string[] {
  const v: unknown = JSON.parse(text);
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
}

const lastStatusOf = (s: string): Webhooks.LastResponse["status"] =>
  s === "active" || s === "failed" ? s : "unused";

function fromWebhookRow(repoId: number, r: WebhookRow): StoredHook {
  return {
    val: {
      repoId,
      webhookId: r.webhookId,
      name: "web",
      active: r.active !== 0,
      events: strings(r.events),
      config: {
        url: r.url,
        contentType: r.contentType === "form" ? "form" : "json",
        insecureSsl: r.insecureSsl !== 0,
        hasSecret: r.secret !== null,
      },
      lastResponse: {
        code: r.lastCode,
        status: lastStatusOf(r.lastStatus),
        message: r.lastMessage,
      },
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      version: String(r.version),
    },
    sealedSecret: r.secret,
  };
}

/** Every hook, oldest first: at most MAX_HOOKS. */
function listHooks(sql: SqlStorage, repoId: number): StoredHook[] {
  return sql
    .exec<WebhookRow>(
      "SELECT " + HOOK_COLUMNS + " FROM webhooks ORDER BY webhook_id LIMIT ?",
      MAX_HOOKS,
    )
    .toArray()
    .map((r) => fromWebhookRow(repoId, r));
}

function selectHook(
  sql: SqlStorage,
  repoId: number,
  webhookId: number,
): StoredHook | undefined {
  const r = sql
    .exec<WebhookRow>(
      "SELECT " + HOOK_COLUMNS + " FROM webhooks WHERE webhook_id = ?",
      webhookId,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromWebhookRow(repoId, r);
}

function countHooks(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhooks").one().n;
}

/** What a hook is set to: a write's result, every field given. */
interface HookFields {
  readonly active: boolean;
  readonly events: readonly string[];
  readonly url: string;
  readonly contentType: "json" | "form";
  readonly insecureSsl: boolean;
  /** Sealed; null: none. */
  readonly sealedSecret: string | null;
}

function insertHook(sql: SqlStorage, f: HookFields, now: Repo.Millis): number {
  return sql
    .exec<{ id: number }>(
      "INSERT INTO webhooks (active, events, url, content_type, insecure_ssl, secret, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING webhook_id AS id",
      f.active ? 1 : 0,
      JSON.stringify(f.events),
      f.url,
      f.contentType,
      f.insecureSsl ? 1 : 0,
      f.sealedSecret,
      now,
      now,
    )
    .one().id;
}

function updateHook(
  sql: SqlStorage,
  webhookId: number,
  f: HookFields,
  now: Repo.Millis,
): void {
  sql.exec(
    // Changed by its admin: whatever turned it off is theirs to have fixed, so its failures start over.
    "UPDATE webhooks SET active = ?, events = ?, url = ?, content_type = ?, insecure_ssl = ?, secret = ?, " +
      "failures = 0, failing_since = NULL, version = version + 1, updated_at = ? WHERE webhook_id = ?",
    f.active ? 1 : 0,
    JSON.stringify(f.events),
    f.url,
    f.contentType,
    f.insecureSsl ? 1 : 0,
    f.sealedSecret,
    now,
    webhookId,
  );
}

/** Delete a hook and its log (at most KEEP_DELIVERIES rows). Whether it was there. */
function deleteHook(sql: SqlStorage, webhookId: number): boolean {
  const n = sql.exec(
    "DELETE FROM webhooks WHERE webhook_id = ?",
    webhookId,
  ).rowsWritten;
  sql.exec("DELETE FROM webhook_deliveries WHERE webhook_id = ?", webhookId);
  return n > 0;
}

/**
 * The hook as the audit log has it: where it sends what happens here, by host, since a hook's path may
 * be its receiver's secret. `version` climbs with every edit, so a new path or secret shows as one.
 */
const audited = (h: Webhooks.Val | undefined): Audit.State | null =>
  h === undefined
    ? null
    : {
        webhookId: h.webhookId,
        host: new URL(h.config.url).host,
        events: h.events,
        active: h.active,
        insecureSsl: h.config.insecureSsl,
        hasSecret: h.config.hasSecret,
        version: h.version,
      };

/**
 * The audit log's first entries here (webhooks 2): the hooks that stood when it began, by nobody. In
 * TypeScript for the host, which SQL can't read from a URL.
 */
function auditStanding(storage: DurableObjectStorage): void {
  const { sql } = storage;
  if (countHooks(sql) === 0) return;
  const { repoId, tenantId } = sql
    .exec<{ repoId: number; tenantId: number }>(
      "SELECT repo_id AS repoId, tenant_id AS tenantId FROM repo",
    )
    .one();
  const standing: AuditSql.ActParams = {
    actor: Audit.NOBODY,
    now: Date.now(),
    from: { act: null, why: "already-there" },
    homes: [tenantId],
  };
  AuditSql.act(storage, standing, () => {
    for (const { val } of listHooks(sql, repoId))
      AuditSql.entry(sql, {
        what: "webhook",
        who: null,
        on: { kind: "repository", id: repoId },
        before: null,
        after: audited(val),
      });
  });
}

type DeliveryRow = {
  readonly deliveryId: number;
  readonly webhookId: number;
  readonly guid: string;
  readonly event: string;
  readonly action: string | null;
  readonly eventSeq: number | null;
  readonly redelivery: number;
  readonly statusCode: number;
  readonly status: string;
  readonly durationMs: number;
  readonly deliveredAt: number;
  readonly attempt: number;
};

const SUMMARY_COLUMNS =
  "delivery_id AS deliveryId, webhook_id AS webhookId, guid, event, action, event_seq AS eventSeq, " +
  "redelivery, status_code AS statusCode, status, duration_ms AS durationMs, delivered_at AS deliveredAt, attempt";

function fromDeliveryRow(
  repoId: number,
  r: DeliveryRow,
): Webhooks.DeliverySummary {
  return {
    repoId,
    deliveryId: r.deliveryId,
    webhookId: r.webhookId,
    guid: r.guid,
    event: r.event,
    action: r.action,
    eventSeq: r.eventSeq,
    redelivery: r.redelivery !== 0,
    statusCode: r.statusCode,
    status: r.status,
    durationMs: r.durationMs,
    deliveredAt: r.deliveredAt,
    attempt: r.attempt,
  };
}

/** A hook's deliveries newest first, before delivery `before` (null: the newest), within the window. */
function listDeliveries(
  sql: SqlStorage,
  repoId: number,
  webhookId: number,
  before: number | null,
  limit: number,
  now: Repo.Millis,
): Webhooks.DeliverySummary[] {
  return sql
    .exec<DeliveryRow>(
      "SELECT " +
        SUMMARY_COLUMNS +
        " FROM webhook_deliveries WHERE webhook_id = ? AND delivery_id < ? AND delivered_at >= ? " +
        "ORDER BY delivery_id DESC LIMIT ?",
      webhookId,
      before ?? Number.MAX_SAFE_INTEGER,
      now - DELIVERY_KEEP_MS,
      limit,
    )
    .toArray()
    .map((r) => fromDeliveryRow(repoId, r));
}

function half(text: string): Webhooks.DeliveryHalf {
  const v: unknown = JSON.parse(text);
  if (typeof v !== "object" || v === null)
    return { headers: {}, payload: null, cut: null };
  const headers: unknown = Reflect.get(v, "headers");
  const payload: unknown = Reflect.get(v, "payload");
  const cut: unknown = Reflect.get(v, "cut");
  const h: Record<string, string> = {};
  if (typeof headers === "object" && headers !== null)
    for (const [k, x] of Object.entries(headers))
      if (typeof x === "string") h[k] = x;
  return {
    headers: h,
    payload: typeof payload === "string" ? payload : null,
    cut: typeof cut === "number" ? cut : null,
  };
}

/** One delivery with its request and response (`redeliverable` is the ops' to decide), within the window. */
function selectDelivery(
  sql: SqlStorage,
  repoId: number,
  webhookId: number,
  deliveryId: number,
  now: Repo.Millis,
): Omit<Webhooks.DeliveryVal, "redeliverable"> | undefined {
  const r = sql
    .exec<DeliveryRow & { request: string; response: string }>(
      "SELECT " +
        SUMMARY_COLUMNS +
        ", request, response FROM webhook_deliveries WHERE webhook_id = ? AND delivery_id = ? AND delivered_at >= ?",
      webhookId,
      deliveryId,
      now - DELIVERY_KEEP_MS,
    )
    .toArray()[0];
  return r === undefined
    ? undefined
    : {
        ...fromDeliveryRow(repoId, r),
        request: half(r.request),
        response: half(r.response),
      };
}

/** A body as stored: at most MAX_STORED_BODY characters, and its length when it was longer. */
function cutBody(
  headers: Readonly<Record<string, string>>,
  body: string | null,
): Webhooks.DeliveryHalf {
  if (body === null || body.length <= MAX_STORED_BODY)
    return { headers, payload: body, cut: null };
  return {
    headers,
    payload: body.slice(0, MAX_STORED_BODY),
    cut: body.length,
  };
}

/**
 * Record one attempt, set the hook's last response, and prune its log: what's past
 * KEEP_DELIVERIES or DELIVERY_KEEP_MS goes (each a range on the hook's index). Its id.
 */
function insertDelivery(
  sql: SqlStorage,
  r: Webhooks.DeliveryResult,
  now: Repo.Millis,
): number {
  const m = r.message;
  const id = sql
    .exec<{ id: number }>(
      "INSERT INTO webhook_deliveries (webhook_id, guid, event, action, event_seq, redelivery, status_code, status, " +
        "duration_ms, delivered_at, attempt, request, response) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "RETURNING delivery_id AS id",
      m.webhookId,
      m.guid,
      m.event,
      m.action,
      m.eventSeq,
      m.redeliver === null ? 0 : 1,
      r.statusCode,
      r.status,
      r.durationMs,
      now,
      r.attempt,
      JSON.stringify(cutBody(r.request.headers, r.request.payload)),
      JSON.stringify(cutBody(r.response.headers, r.response.payload)),
    )
    .one().id;
  const ok = r.statusCode >= 200 && r.statusCode < 300;
  sql.exec(
    "UPDATE webhooks SET last_code = ?, last_status = ?, last_message = ?, " +
      "failures = CASE WHEN ? THEN 0 ELSE failures + 1 END, " +
      "failing_since = CASE WHEN ? THEN NULL ELSE COALESCE(failing_since, ?) END WHERE webhook_id = ?",
    r.statusCode === 0 ? null : r.statusCode,
    ok ? "active" : "failed",
    r.status,
    ok ? 1 : 0,
    ok ? 1 : 0,
    now,
    m.webhookId,
  );
  // Failing for long enough, and often enough, it's turned off, saying why where its admin reads it.
  sql.exec(
    "UPDATE webhooks SET active = 0, last_message = ? WHERE webhook_id = ? AND active = 1 " +
      "AND failures >= ? AND failing_since <= ?",
    OFF_MESSAGE,
    m.webhookId,
    OFF_AFTER_FAILURES,
    now - FAILING_FOR_MS,
  );
  // The hook's own KEEP_DELIVERIES newest: ids are shared by every hook of the repository, so
  // the cut is the hook's own row past them, never `id - KEEP_DELIVERIES`.
  sql.exec(
    "DELETE FROM webhook_deliveries WHERE webhook_id = ? AND (delivered_at < ? OR delivery_id <= COALESCE(" +
      "(SELECT delivery_id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY delivery_id DESC LIMIT 1 OFFSET ?), 0))",
    m.webhookId,
    now - DELIVERY_KEEP_MS,
    m.webhookId,
    KEEP_DELIVERIES,
  );
  return id;
}

/** What a hook turned off by its failures says, in its last_response. */
const OFF_MESSAGE =
  "Turned off: its last " +
  String(OFF_AFTER_FAILURES) +
  " delivery attempts failed, for more than a day. Fix the receiver, then set it active again.";

/**
 * Count a ping or a redelivery against the hook's hour: false when it has had ASKS_PER_HOUR in the
 * hour since its first, and then counts nothing.
 */
function takeAsk(
  sql: SqlStorage,
  webhookId: number,
  now: Repo.Millis,
): boolean {
  const hourAgo = now - 3_600_000;
  return (
    sql.exec(
      "UPDATE webhooks SET asks = CASE WHEN asks_from <= ? THEN 1 ELSE asks + 1 END, " +
        "asks_from = CASE WHEN asks_from <= ? THEN ? ELSE asks_from END " +
        "WHERE webhook_id = ? AND (asks_from <= ? OR asks < ?)",
      hourAgo,
      hourAgo,
      now,
      webhookId,
      hourAgo,
      ASKS_PER_HOUR,
    ).rowsWritten > 0
  );
}

export type { StoredHook, HookFields, WebhookRow as Row };
export {
  webhooksMigrations as migrations,
  audited,
  listHooks as list,
  selectHook as select,
  countHooks as count,
  insertHook as insert,
  updateHook as update,
  deleteHook as remove,
  listDeliveries,
  selectDelivery,
  insertDelivery,
  takeAsk,
  OFF_MESSAGE,
};
