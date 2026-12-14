// Repository webhooks, stored in the Repo DO (MODEL.md §5, `hooks`). Functions over the DO's
// SQL, so the Repo DO class only forwards RPCs here. GitHub's REST shapes are built in api.ts.

import type { SqlStorage } from "@cloudflare/workers-types";
import type { RepoEvent } from "../events/emit";
import { repoHtmlUrl } from "../accounts/names";
import { handleOf, ownerTypeOf } from "../events/emit";
import { CONVERSATION_EVENTS, conversationPayload } from "./conversation";
import { prunePrefix } from "../retention";
import { parseJson } from "../json";

export interface HookConfig {
  url: string;
  content_type: "json" | "form";
  insecure_ssl: "0" | "1";
  secret: string | null;
}

export interface HookRow {
  id: number;
  name: string;
  active: boolean;
  events: string[];
  config: HookConfig;
  created_at: number;
  updated_at: number;
  last_response: {
    code: number | null;
    status: string;
    message: string | null;
  };
}

export interface DeliveryRow {
  id: number;
  guid: string;
  hook_id: number;
  event: string;
  action: string | null;
  event_seq: number | null;
  redelivery: boolean;
  status_code: number;
  status: string;
  duration: number;
  delivered_at: number;
  attempt: number;
  /** `cut`: the body's length when it was longer than githost stores (MAX_STORED_BODY). */
  request: { headers: Record<string, string>; payload: string; cut?: number };
  response: {
    headers: Record<string, string>;
    payload: string | null;
    cut?: number;
  };
  /** False when a redelivery can't send the original body (it was cut and its event has gone). */
  redeliverable?: boolean;
}

/** GitHub's limit: 20 webhooks per event per repository. */
export const MAX_HOOKS = 20;
/** Deliveries kept per hook (older ones are pruned as new ones are recorded). */
export const KEEP_DELIVERIES = 500;
/**
 * Stored request and response bodies past this many characters are cut, with a marker saying so
 * (docs/selfhost/retention.md). A redelivery of a cut request re-builds it from its event while the
 * outbox still holds it (7 days, events/emit.ts).
 */
export const MAX_STORED_BODY = 65_536;
/** Before 64 KB cuts were marked, request bodies were cut silently at this length. */
const OLD_CUT = 256_000;
/** How long a delivery's detail is kept, from its delivered_at (PRODUCT.md): 30 days. */
export const DELIVERY_KEEP_MS = 30 * 86_400_000;
const PRUNE_PAGE = 2_000;

/** A body as stored: at most MAX_STORED_BODY characters, then a marker with its full length. */
export function cutBody(body: string): { payload: string; cut?: number } {
  if (body.length <= MAX_STORED_BODY) return { payload: body };
  return {
    payload:
      body.slice(0, MAX_STORED_BODY) +
      `\n[githost: cut at ${MAX_STORED_BODY.toLocaleString("en-US")} of ${body.length.toLocaleString("en-US")} characters]`,
    cut: body.length,
  };
}

/** Whether a stored request body is cut short (marked, or from before the marker). */
export const isCut = (d: DeliveryRow): boolean =>
  d.request.cut !== undefined || d.request.payload.length >= OLD_CUT;

/** One page of deliveries past 30 days, oldest first by delivered_at (src/retention.ts). */
export function pruneDeliveries(
  sql: SqlStorage,
  now: number,
): number | undefined {
  return prunePrefix(sql, {
    table: "hook_deliveries",
    key: "id",
    time: "delivered_at",
    cutoff: now - DELIVERY_KEEP_MS,
    keepMs: DELIVERY_KEEP_MS,
    page: PRUNE_PAGE,
    now,
  }).next;
}

// Frozen: version 1 of the Repo DO's "hooks" migrations (repo/schema.ts).
// Change these tables with a new migration there, never here (src/migrate.ts, docs/selfhost/upgrading.md).
export function ensureHookTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS hooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL DEFAULT 'web',
      active INTEGER NOT NULL DEFAULT 1,
      events TEXT NOT NULL,
      config TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_response TEXT
    );
    CREATE TABLE IF NOT EXISTS hook_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT NOT NULL,
      hook_id INTEGER NOT NULL,
      event TEXT NOT NULL,
      action TEXT,
      event_seq INTEGER,
      redelivery INTEGER NOT NULL DEFAULT 0,
      status_code INTEGER NOT NULL,
      status TEXT NOT NULL,
      duration REAL NOT NULL,
      delivered_at INTEGER NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      request TEXT NOT NULL,
      response TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hook_deliveries_hook ON hook_deliveries(hook_id, id);
  `);
}

type RawHook = {
  id: number;
  name: string;
  active: number;
  events: string;
  config: string;
  created_at: number;
  updated_at: number;
  last_response: string | null;
};

const isObject = (v: unknown): v is object =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

const isStringRecord = (v: unknown): v is Record<string, string> =>
  isObject(v) && Object.values(v).every((x) => typeof x === "string");

const isHookConfig = (v: unknown): v is HookConfig =>
  isObject(v) &&
  "url" in v &&
  typeof v.url === "string" &&
  "content_type" in v &&
  (v.content_type === "json" || v.content_type === "form") &&
  "insecure_ssl" in v &&
  (v.insecure_ssl === "0" || v.insecure_ssl === "1") &&
  "secret" in v &&
  (v.secret === null || typeof v.secret === "string");

const isLastResponse = (v: unknown): v is HookRow["last_response"] =>
  isObject(v) &&
  "code" in v &&
  (v.code === null || typeof v.code === "number") &&
  "status" in v &&
  typeof v.status === "string" &&
  "message" in v &&
  (v.message === null || typeof v.message === "string");

/** A stored request or response: `headers` and `payload` (a response's may be null), `cut` when cut. */
const isStoredBody = (v: unknown, nullablePayload: boolean): boolean =>
  isObject(v) &&
  "headers" in v &&
  isStringRecord(v.headers) &&
  "payload" in v &&
  (typeof v.payload === "string" || (nullablePayload && v.payload === null)) &&
  (!("cut" in v) || typeof v.cut === "number");

const isStoredRequest = (v: unknown): v is DeliveryRow["request"] =>
  isStoredBody(v, false);
const isStoredResponse = (v: unknown): v is DeliveryRow["response"] =>
  isStoredBody(v, true);

/** The row's JSON column, which this file wrote: checked, so a damaged row says so. */
function column<T>(text: string, what: string, is: (v: unknown) => v is T): T {
  const v = parseJson(text);
  if (!is(v)) throw new Error(`stored ${what} is not what was written`);
  return v;
}

const hookOf = (r: RawHook): HookRow => ({
  id: r.id,
  name: r.name,
  active: r.active !== 0,
  events: column(r.events, "hook events", isStrings),
  config: column(r.config, "hook config", isHookConfig),
  created_at: r.created_at,
  updated_at: r.updated_at,
  last_response:
    r.last_response !== null
      ? column(r.last_response, "hook last_response", isLastResponse)
      : { code: null, status: "unused", message: null },
});

export function listHooks(sql: SqlStorage): HookRow[] {
  return sql
    .exec<RawHook>("SELECT * FROM hooks ORDER BY id LIMIT ?", MAX_HOOKS * 5)
    .toArray()
    .map(hookOf);
}

export function getHook(sql: SqlStorage, id: number): HookRow | undefined {
  const r = sql
    .exec<RawHook>("SELECT * FROM hooks WHERE id = ?", id)
    .toArray()[0];
  return r !== undefined ? hookOf(r) : undefined;
}

export function createHook(
  sql: SqlStorage,
  h: { name: string; active: boolean; events: string[]; config: HookConfig },
): HookRow | { error: string } {
  const n = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hooks").one().n;
  if (n >= MAX_HOOKS)
    return { error: `a repository has at most ${MAX_HOOKS} hooks` };
  const now = Date.now();
  sql.exec(
    "INSERT INTO hooks (name, active, events, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    h.name,
    h.active ? 1 : 0,
    JSON.stringify(h.events),
    JSON.stringify(h.config),
    now,
    now,
  );
  const id = sql
    .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
    .one().id;
  const made = getHook(sql, id);
  if (made === undefined) throw new Error(`hook ${id} was just inserted`);
  return made;
}

export function updateHook(
  sql: SqlStorage,
  id: number,
  u: { active?: boolean; events?: string[]; config?: Partial<HookConfig> },
): HookRow | undefined {
  const h = getHook(sql, id);
  if (h === undefined) return undefined;
  const config = { ...h.config, ...u.config };
  sql.exec(
    "UPDATE hooks SET active = ?, events = ?, config = ?, updated_at = ? WHERE id = ?",
    (u.active ?? h.active) ? 1 : 0,
    JSON.stringify(u.events ?? h.events),
    JSON.stringify(config),
    Date.now(),
    id,
  );
  return getHook(sql, id);
}

export function deleteHook(sql: SqlStorage, id: number): boolean {
  const n = sql.exec("DELETE FROM hooks WHERE id = ?", id).rowsWritten;
  sql.exec("DELETE FROM hook_deliveries WHERE hook_id = ?", id);
  return n > 0;
}

/** Active hooks subscribed to `type` (`*` subscribes to everything). */
export function hooksFor(sql: SqlStorage, type: string): number[] {
  return listHooks(sql)
    .filter(
      (h) => h.active && (h.events.includes("*") || h.events.includes(type)),
    )
    .slice(0, MAX_HOOKS)
    .map((h) => h.id);
}

type RawDelivery = Omit<
  DeliveryRow,
  "redelivery" | "request" | "response" | "redeliverable"
> & { redelivery: number; request: string; response: string };

const deliveryOf = (r: RawDelivery): DeliveryRow => ({
  ...r,
  redelivery: r.redelivery !== 0,
  request: column(r.request, "delivery request", isStoredRequest),
  response: column(r.response, "delivery response", isStoredResponse),
});

/** Newest first; `before` is a delivery id (the cursor). */
export function deliveries(
  sql: SqlStorage,
  hookId: number,
  perPage: number,
  before: number | null,
): DeliveryRow[] {
  return sql
    .exec<RawDelivery>(
      "SELECT * FROM hook_deliveries WHERE hook_id = ? AND id < ? ORDER BY id DESC LIMIT ?",
      hookId,
      before ?? Number.MAX_SAFE_INTEGER,
      perPage,
    )
    .toArray()
    .map(deliveryOf);
}

export function getDelivery(
  sql: SqlStorage,
  hookId: number,
  id: number,
): DeliveryRow | undefined {
  const r = sql
    .exec<RawDelivery>(
      "SELECT * FROM hook_deliveries WHERE hook_id = ? AND id = ?",
      hookId,
      id,
    )
    .toArray()[0];
  return r !== undefined ? deliveryOf(r) : undefined;
}

export function recordDelivery(
  sql: SqlStorage,
  d: Omit<DeliveryRow, "id">,
): number {
  const req = { headers: d.request.headers, ...cutBody(d.request.payload) };
  const res = {
    headers: d.response.headers,
    ...(d.response.payload === null
      ? { payload: null }
      : cutBody(d.response.payload)),
  };
  sql.exec(
    `INSERT INTO hook_deliveries (guid, hook_id, event, action, event_seq, redelivery, status_code, status, duration, delivered_at, attempt, request, response)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    d.guid,
    d.hook_id,
    d.event,
    d.action,
    d.event_seq,
    d.redelivery ? 1 : 0,
    d.status_code,
    d.status,
    d.duration,
    d.delivered_at,
    d.attempt,
    JSON.stringify(req),
    JSON.stringify(res),
  );
  const id = sql
    .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
    .one().id;
  sql.exec(
    "UPDATE hooks SET last_response = ? WHERE id = ?",
    JSON.stringify({
      code: d.status_code !== 0 ? d.status_code : null,
      status: d.status_code >= 200 && d.status_code < 300 ? "active" : "failed",
      message: d.status,
    }),
    d.hook_id,
  );
  sql.exec(
    "DELETE FROM hook_deliveries WHERE hook_id = ? AND id <= ?",
    d.hook_id,
    id - KEEP_DELIVERIES,
  );
  return id;
}

/** What the delivery consumer queues per (event, hook), and for pings and redeliveries. */
export interface DeliveryMessage {
  repo: string;
  hook: number;
  /** The event's seq in the Repo DO; null for a ping or a redelivery. */
  seq: number | null;
  event: string;
  action: string | null;
  guid: string;
  /** Redeliver: the delivery whose request is sent again. */
  redeliver?: number;
}

/** A `hook-deliveries` message's body is a DeliveryMessage: its required fields, checked as it's consumed. */
export function isDeliveryMessage(b: unknown): b is DeliveryMessage {
  return (
    typeof b === "object" &&
    b !== null &&
    "repo" in b &&
    typeof b.repo === "string" &&
    "hook" in b &&
    typeof b.hook === "number" &&
    "seq" in b &&
    (b.seq === null || typeof b.seq === "number") &&
    "event" in b &&
    typeof b.event === "string" &&
    "action" in b &&
    (b.action === null || typeof b.action === "string") &&
    "guid" in b &&
    typeof b.guid === "string"
  );
}

/** A delivery GUID that's the same for every attempt of one event to one hook (idempotency). */
export async function deliveryGuid(
  eventId: string,
  hookId: number,
): Promise<string> {
  const d = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${eventId}/${hookId}`),
    ),
  );
  const h = [...d.slice(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 17), 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The repository and sender objects GitHub adds to every payload. */
export function deliveryBody(
  ev: RepoEvent,
  origin: string,
  sql?: SqlStorage,
): Record<string, unknown> {
  // "owner/name", or a bare name in the acceptance namespace.
  const [first, second] = ev.repo.full_name.split("/", 2);
  const owner =
    first !== undefined && second !== undefined ? first : "acceptance";
  const name = second ?? ev.repo.full_name;
  // Comments: GitHub's `comment` and `issue` / `pull_request` objects (hooks/conversation.ts).
  const shaped =
    sql !== undefined && CONVERSATION_EVENTS.has(ev.type)
      ? conversationPayload(
          sql,
          ev,
          handleOf(ev.repo.full_name),
          owner,
          name,
          origin,
        )
      : null;
  return {
    ...(shaped ?? {
      ...(ev.action !== null ? { action: ev.action } : {}),
      ...ev.payload,
    }),
    repository: repositoryObject(
      ev.repo.id,
      owner,
      name,
      ev.repo.visibility,
      origin,
      // Built in the Repo DO, which knows its owner even for an envelope from before it was carried.
      ev.repo.owner_type ?? (sql !== undefined ? ownerTypeOf(sql) : undefined),
    ),
    sender: { login: ev.actor.login, id: ev.actor.id, type: ev.actor.type },
  };
}

/** GitHub's repository object; `id` is null for a repository whose DO predates stored ids. */
export function repositoryObject(
  id: number | undefined,
  owner: string,
  name: string,
  visibility: string,
  origin: string,
  /** The owner's type (RepoRef.owner_type); absent from envelopes sent before it was carried, which read as before. */
  ownerType: "User" | "Organization" = "Organization",
) {
  const full =
    owner === "acceptance" && !name.includes("/") ? name : `${owner}/${name}`;
  return {
    id: id ?? null,
    name,
    full_name: `${owner}/${name}`,
    private: visibility !== "public",
    visibility,
    owner: { login: owner, type: ownerType },
    html_url: repoHtmlUrl(origin, { owner, name }),
    url: `${origin}/api/v3/repos/${owner}/${name}`,
    clone_url: `${origin}/${full}.git`,
  };
}
