// The Inbox Domain's Durable Object (backend-domain): one principal's notifications, `i<accountId>`.
// Program design: design/inbox.md and ../inbox-domain.md; its routes are inbox-routes.ts, and that
// table drives the edge.
//
// The edge, in order: read the claims once (addressed to this object); match the route in
// INBOX_ROUTES and check the claims against its `accepts`; an Inbox not constructed answers 404 to
// everything but `POST /` and `DELETE /`; an agent's seal is checked fresh against its home Tenant;
// principal claims must be the owner's (but for `POST /messages`, which is to the owner); dispatch by
// the row's aspect and "METHOD path"; errors become responses; an unread body is drained; the
// `finally` arms the alarm from the actor queue.
//
// Request routes make no outside call but the device test: settling, waking and pushing run on the
// actor queue behind their aspects' marks (inbox-actor.ts), and the alarm drains it within 10
// subrequests by declared cost. The agents' channel is a Hibernatable WebSocket: the Inbox holds no
// memory per waiting agent, and settle sends "ready" frames to the sockets it reads back from the
// runtime.
//
// Interleaving
// - await getAuthClaims (crypto.subtle.verify): not storage, so the input gate opens and other
//   requests (and the alarm) may run. After it, initContext re-reads the entity.
// - await requireFreshGrant: for an agent, one read of its grant version at its home Tenant. After
//   it, initContext re-reads the entity.
// - await testDevice's send: the device is re-read after it, by id, before its outcome is written.
// - The alarm's receivers: see each (slots-ops.ts, wake-ops.ts, push-ops.ts).
// - Every write is one transactionSync, so nothing interleaves inside a write.
import { DurableObject } from "cloudflare:workers";
import type {
  AlarmInvocationInfo,
  DurableObjectState,
  WebSocket,
} from "@cloudflare/workers-types";
import { ALARM_BUDGETS } from "../routes.ts";
import type { Env } from "../cloudflare.ts";
import {
  checkGrantVersion,
  getAuthClaims,
  importIssuerKeys,
  stoppedRefusal,
  viaOf,
  type Principal as ClaimsPrincipal,
  type OpenedClaims,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import { FRONTS } from "@githost/lib/route-table";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { type Migration, Schema } from "@githost/lib/migrate";
import * as QueueOps from "@githost/lib/queue-ops";
import * as QueueSql from "@githost/lib/queue-sql";
import { actingAgent, matchRoute, requireAccepted } from "../route-guard.ts";
import {
  contract,
  intParam,
  isInt,
  isStr,
  limitParam,
  readObject,
  type Json,
} from "../tenant/tenant-parse.ts";
import type { AgentGrant } from "../tenant/reach/reach.ts";
import * as ChainSql from "./chain/chain-sql.ts";
import * as HandoffOps from "./heir/handoff-ops.ts";
import * as HeirOps from "./heir/heir-ops.ts";
import * as DecisionsSql from "./decisions/decisions-sql.ts";
import * as InboxActor from "./inbox-actor.ts";
import type * as Ctx from "./inbox-context.ts";
import { REASON_NAMES, isReason } from "@githost/github-shapes/notifications";
import { decisionEntryOf, deliveryOf } from "./inbox-json.ts";
import { portsFromEnv } from "./inbox-ports.ts";
import { INBOX_ROUTES, STATS_PURPOSE } from "./inbox-routes.ts";
import * as InboxSql from "./inbox-sql.ts";
import { readableAmong } from "./readable-ops.ts";
import { keyInScope, reaches, scopeOf, withheldBy } from "./inbox-scope.ts";
import * as Inbox from "./inbox.ts";
import * as InvolvedSql from "./involved/involved-sql.ts";
import * as MutesOps from "./mutes/mutes-ops.ts";
import * as MutesSql from "./mutes/mutes-sql.ts";
import * as PushOps from "./push/push-ops.ts";
import * as PushSql from "./push/push-sql.ts";
import * as RetentionSql from "./retention/retention-sql.ts";
import * as SlotsOps from "./slots/slots-ops.ts";
import * as AsksSql from "./asks/asks-sql.ts";
import * as SlotsSql from "./slots/slots-sql.ts";
import * as StreamOps from "./stream/stream-ops.ts";
import * as StreamSql from "./stream/stream-sql.ts";
import * as ThreadsNamed from "./threads/threads-named.ts";
import * as ThreadsOps from "./threads/threads-ops.ts";
import * as ThreadsSql from "./threads/threads-sql.ts";
import * as WakeOps from "./wake/wake-ops.ts";
import * as InboxTimelineSql from "./timeline/timeline-sql.ts";
import * as InboxMentionsSql from "./mentions/mentions-sql.ts";
import * as HeldOps from "./held/held-ops.ts";
import * as WakeSql from "./wake/wake-sql.ts";
import * as SubscriptionsSql from "./subscriptions/subscriptions-sql.ts";
import * as WatchesSql from "./watches/watches-sql.ts";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";

/** Every aspect's migrations, in the order they apply. A new aspect adds its spread here. */
const MIGRATIONS: readonly Migration[] = [
  ...QueueSql.migrations,
  ...InboxSql.migrations,
  ...ThreadsSql.migrations,
  ...SlotsSql.migrations,
  ...AsksSql.migrations,
  ...WakeSql.migrations,
  ...WatchesSql.migrations,
  ...SubscriptionsSql.migrations,
  ...DecisionsSql.migrations,
  ...InvolvedSql.migrations,
  ...MutesSql.migrations,
  ...PushSql.migrations,
  ...RetentionSql.migrations,
  ...StreamSql.migrations,
  ...ChainSql.migrations,
  ...InboxTimelineSql.migrations,
  ...InboxMentionsSql.migrations,
];

/** Who sends a message: the principal, and the program a person sent it through (githost#112). */
const senderOf = (principal: ClaimsPrincipal): Inbox.Sender => ({
  kind: principal.kind,
  id: principal.id,
  login: principal.login,
  owner: principal.owner,
  chain: principal.chain,
  session: principal.session,
  via: viaOf(principal),
});

/** The one request a stopped agent may make here beside a read, and only as held-ops.ts allows. */
const heldRoute = (method: string, path: string): boolean =>
  method === "POST" && path === "/messages";

/** A page of a list. */
const PAGE = 100;
/** The threads a page holds when the caller names no limit, as GitHub's notifications. */
const THREADS_PAGE = 50;
/** `limit` on GET /threads: THREADS_PAGE when absent, at most PAGE. */
function threadsLimit(url: URL): number {
  const n = intParam(url, "limit", THREADS_PAGE);
  return n >= 1 && n <= PAGE ? n : contract("limit must be 1–" + String(PAGE));
}
/** A device's id, as the caller names it (web: a hash of the endpoint). */
const DEVICE_ID = /^[A-Za-z0-9._~-]{1,128}$/;
/**
 * A read marker's name, as main took it: 1 to 300 characters, slashes included (web's project
 * overview marks `record:<repoId>/<project>`), and no control characters. One path segment, its
 * slashes encoded; the route decodes it.
 */
const THING = /^[^\p{Cc}]{1,300}$/u;
/** A message's id, as ThreadsOps.message makes it: hex. */
const MESSAGE_ID = /^[0-9a-f]{1,64}$/;

/**
 * The account's own writes that take its full credential (a session, or a full-access token),
 * never a fine-grained one, as main's fineGrainedWrite refused every user-level write: a message,
 * a mute, a mark, and a push device.
 */
const FULL_CREDENTIAL: ReadonlySet<string> = new Set([
  "POST /messages",
  "GET /messages/:messageId",
  "POST /marks/:thing",
  "PUT /mutes/:kind/:key",
  "DELETE /mutes/:kind/:key",
  "PUT /devices/:deviceId",
  "PATCH /devices/:deviceId",
  "DELETE /devices/:deviceId",
  "POST /devices/:deviceId/test",
]);

/** A mute's label is its thread's title, so it's shown only to who may see every kind of line there. */
const muteShown = (
  scope: Inbox.Scope | null,
  m: Pick<Inbox.Mute, "kind" | "repoId">,
): boolean =>
  reaches(scope, m.repoId) &&
  (scope === null || m.kind === "repo" || scope.lacks.length === 0);

/** Lists of titles and text whose rows don't say what they'd ask for: nothing narrowed reads them. */
const WHOLE: ReadonlySet<string> = new Set([
  "GET /involved",
  "GET /open-work",
  "GET /decisions/repos",
]);

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const noContent = (): Response => new Response(null, { status: 204 });

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * The principal the claims name: a bare seal, or the seal a service claim acts on (a front's call
 * for its caller). Undefined for a service acting for no one's seal, or no claims.
 */
function principalOf(
  opened: OpenedClaims | undefined,
): ClaimsPrincipal | undefined {
  const c = opened?.claims;
  const sealed =
    c?.kind === "service" && c.acting.kind === "on" ? c.acting.claims : c;
  return sealed !== undefined &&
    (sealed.kind === "user" ||
      sealed.kind === "agent" ||
      sealed.kind === "connector")
    ? sealed
    : undefined;
}

/** A path parameter matched by `pattern`, or 404 (a malformed id names nothing). */
function idParam(
  params: Readonly<Record<string, string>>,
  name: string,
  pattern: RegExp,
): string {
  const v = params[name] ?? "";
  return pattern.test(v) ? v : notFound();
}

/** A numeric path parameter, or 404. */
function numParam(
  params: Readonly<Record<string, string>>,
  name: string,
): number {
  const v = params[name] ?? "";
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 && String(n) === v ? n : notFound();
}

/** `?name=true` (or 1): a flag. */
function flagParam(url: URL, name: string): boolean {
  const v = url.searchParams.get(name);
  return v === "true" || v === "1";
}

/** `?place=`: repository or account, else 400; undefined when absent. */
function placeParam(url: URL): Inbox.ThreadPlace | undefined {
  const v = url.searchParams.get("place");
  if (v === null || v === "") return undefined;
  return v === "repository" || v === "account"
    ? v
    : contract("place is repository or account");
}

/** `?reason=`: one of the inbox's, or undefined when absent. */
function reasonParam(url: URL): Inbox.Reason | undefined {
  const v = url.searchParams.get("reason");
  if (v === null || v === "") return undefined;
  return isReason(v)
    ? v
    : contract("reason is one of " + REASON_NAMES.join(", "));
}

/** `?name=` as an integer, or null when absent. */
function optionalInt(url: URL, name: string): number | null {
  const v = url.searchParams.get(name);
  return v === null || v === "" ? null : intParam(url, name, 0);
}

/** An offset cursor (a page's position), 0 when absent. */
function offsetCursor(url: URL): number {
  const v = url.searchParams.get("cursor");
  if (v === null || v === "") return 0;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 && String(n) === v
    ? n
    : contract("cursor is not one this list gave");
}

/** The next offset cursor: null when the page wasn't full. */
const nextOffset = (
  offset: number,
  got: number,
  limit: number,
): string | null => (got === limit ? String(offset + got) : null);

/** The thread list's cursor: `<updatedAt>.<threadId>` of the last thread. */
function threadsCursor(
  url: URL,
): { readonly updatedAt: number; readonly threadId: number } | null {
  const v = url.searchParams.get("cursor");
  if (v === null || v === "") return null;
  const m = /^(\d+)\.(\d+)$/.exec(v);
  if (m === null) return contract("cursor is not one this list gave");
  return { updatedAt: Number(m[1]), threadId: Number(m[2]) };
}

/** `?repoIds=1,2,3`: the ids, or empty. */
function idsParam(url: URL, name: string): readonly number[] {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return [];
  const ids = raw.split(",").map(Number);
  return ids.length <= PAGE &&
    ids.every((n) => Number.isSafeInteger(n) && n > 0)
    ? ids
    : contract(name + " must be at most 100 comma-separated ids");
}

function feedOf(body: Json): Inbox.FeedBody {
  const list = body.decisions;
  if (!Array.isArray(list) || list.length > PAGE)
    return contract("decisions must be a list of at most 100");
  return {
    decisions: list.map((e: unknown): Inbox.DecisionEntry => {
      const entry = decisionEntryOf(e);
      return typeof entry === "string" ? contract(entry) : entry;
    }),
  };
}

function asleepOf(body: Json): Inbox.AsleepBody {
  if (!isStr(body.sessionId) || !isInt(body.at))
    return contract("asleep takes {sessionId, at}");
  return { sessionId: body.sessionId, at: body.at };
}

function markOf(body: Json): Inbox.MarkBody {
  if (!isInt(body.at) || body.at < 0)
    return contract("mark takes {at}, a time or 0");
  return { at: body.at };
}

class InboxDomain extends DurableObject<Env> {
  context: Ctx.Context | undefined;
  /** The ports the context carries: built once from env, or given by a test. */
  ports: Ctx.Ports | undefined;
  /** The schema, checked once per wake (lib/migrate.ts Schema). */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Inbox", ctx.id);
    this.context = undefined;
    this.ports = undefined;
    this.schema = new Schema(ctx.storage, MIGRATIONS);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      let response: Response;
      try {
        response = await this.route(request);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status === 500)
          console.error(error);
        response = toHttpErrorResponse(error);
      } finally {
        if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      }
      return response;
    } finally {
      await this.scheduleAlarm();
    }
  }

  override async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const context = this.initContext();
    if (context === undefined) return;
    try {
      await QueueOps.drain<Ctx.Context, InboxActor.Message>(context, {
        retrying: alarmInfo?.isRetry,
        entity: "inbox:" + Inbox.objectName(context.entity),
        ...QueueOps.drainBudget<Ctx.Context, InboxActor.Message>(
          ALARM_BUDGETS.InboxDomain,
          InboxActor.policies,
          InboxActor.receive,
        ),
        policies: InboxActor.policies,
        now: context.ports.now,
        retryAfter: (attempts, retry) =>
          Math.min(retry.baseMs * 2 ** Math.max(0, attempts - 1), retry.capMs),
      });
    } finally {
      await this.scheduleAlarm();
    }
  }

  /** A message on the channel: a ping is answered; nothing else is read (acks are HTTP). */
  override async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (message === "ping") ws.send("pong");
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    await this.channelClosed(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.channelClosed(ws);
  }

  /**
   * The last open channel closed: if something that may wake the agent waits, it's judged once a next
   * poll has had time to open (WakeOps.stopListening); with nothing waiting, nothing is written. Not
   * one closed because its session went asleep: /asleep judged already.
   */
  async channelClosed(ws: WebSocket): Promise<void> {
    const context = this.initContext();
    if (context === undefined) return;
    const attached: unknown = ws.deserializeAttachment();
    if (
      typeof attached === "object" &&
      attached !== null &&
      Reflect.get(attached, "asleep") === true
    )
      return;
    const open = this.ctx.getWebSockets().filter((s) => s !== ws).length;
    if (open === 0) {
      const now = context.ports.now();
      context.storage.transactionSync(() =>
        WakeOps.stopListening(context, now),
      );
    }
    // No finally here to arm the alarm (backend-actor): it's armed inline.
    await this.scheduleAlarm();
  }

  /** Arm the alarm from the queue (the tail of every handler). */
  async scheduleAlarm(): Promise<void> {
    const context = this.context;
    if (context !== undefined)
      await QueueOps.scheduleNextAlarm(context, context.ports.now());
  }

  /**
   * The Domain's context if constructed, else undefined. An Inbox nobody constructed has no schema
   * and gets none here (lib/migrate.ts Schema): a stray request writes nothing and is answered 404.
   */
  initContext(): Ctx.Context | undefined {
    if (!this.schema.built()) return undefined;
    const entity = InboxSql.select(this.ctx.storage.sql);
    if (entity === undefined) return undefined;
    const ports = this.portsOf();
    if (this.context !== undefined) {
      this.context.entity = entity;
      this.context.ports = ports;
      return this.context;
    }
    this.context = {
      env: this.env,
      state: this.ctx,
      storage: this.ctx.storage,
      sql: this.ctx.storage.sql,
      entity,
      activeStream: undefined,
      ports,
    };
    return this.context;
  }

  /** The ports: the Worker's own, unless a test set fakes before the call. */
  portsOf(): Ctx.Ports {
    this.ports ??= portsFromEnv(this.env);
    return this.ports;
  }

  async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, {
      keys,
      self: "repo",
      whileStopped: heldRoute,
    });
    const { route, params } = matchRoute(
      INBOX_ROUTES,
      request.method,
      url.pathname,
    );
    requireAccepted(route, opened);
    const key = route.method + " " + route.path;
    if (key === "POST /") return this.construct(request);
    if (key === "DELETE /") return this.remove();
    const here = this.initContext();
    if (here === undefined) return notFound();
    // A delivery sealed for one recipient (repo's key asks) is theirs alone: another Inbox refuses it.
    if (
      key === "POST /deliver" &&
      opened?.claims.kind === "service" &&
      opened.claims.acting.kind === "for" &&
      opened.claims.acting.id !== here.entity.accountId
    )
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "This delivery is for another account",
      });
    // A message is the one call an agent's authority refusals are held for (held-ops.ts): what
    // refuses it here is kept, and goes through only to whoever answers for it.
    const isMessage = key === "POST /messages";
    const principal = principalOf(opened);
    let held: HttpError | undefined =
      isMessage && principal?.stopped !== undefined
        ? stoppedRefusal(principal.login, principal.stopped)
        : undefined;
    let grant: AgentGrant | null = null;
    try {
      grant = await this.freshGrant(opened);
    } catch (error) {
      if (!isMessage || !HeldOps.holds(error)) throw error;
      held ??= error;
    }
    // Re-read the entity after the await: another request may have changed it meanwhile.
    const context = this.initContext();
    if (context === undefined) return notFound();
    // A front's claim stands for its caller: one with no seal to act on names no one, but for
    // api's seal for a site administrator's read of the counters (its route accepts it alone).
    if (
      principal === undefined &&
      opened !== undefined &&
      opened.claims.kind === "service" &&
      FRONTS.includes(opened.iss) &&
      !(key === "GET /stats" && opened.claims.purpose === STATS_PURPOSE)
    )
      throw new HttpError({
        status: 401,
        type: "unauthenticated",
        message: "A front calls an Inbox on its caller's seal",
      });
    // A principal reads and writes its own Inbox only; a message, and whether it was read, are the
    // calls to another's.
    if (
      principal !== undefined &&
      key !== "POST /messages" &&
      key !== "GET /messages/:messageId" &&
      principal.id !== context.entity.accountId
    )
      return notFound();
    if (
      principal !== undefined &&
      principal.token !== null &&
      FULL_CREDENTIAL.has(key)
    ) {
      const refusal = new HttpError({
        status: 403,
        type: "forbidden",
        message:
          "This takes your own full credential, not a fine-grained token",
      });
      if (!isMessage) throw refusal;
      held ??= refusal;
    }
    if (held !== undefined) {
      if (principal === undefined) throw held;
      return this.heldMessage(context, principal, held, request);
    }
    // The agent itself: who's above it, for its lines' "who's asking" and who may message it.
    if (
      principal !== undefined &&
      principal.kind === "agent" &&
      principal.owner !== null &&
      principal.id === context.entity.accountId
    ) {
      ChainSql.hear(context.sql, {
        owner: principal.owner,
        chain: principal.chain,
        version: principal.grantVersion ?? 0,
      });
      ChainSql.hearScope(
        context.sql,
        scopeOf({ ...principal, token: null }, grant, context.ports.now()),
      );
    }
    // What a token, or an agent's grant, lets its caller see of this Inbox.
    const scope = scopeOf(principal, grant, context.ports.now());
    if (scope !== null && WHOLE.has(key))
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "This takes a credential that nothing narrows",
      });
    const access: Ctx.ContextAccess = { context, opened, scope };
    switch (route.aspect) {
      case "inbox": {
        if (key !== "PUT /retired") return json(context.entity);
        const { at } = await readObject(request);
        if (!isInt(at)) return contract("at must be a time in milliseconds");
        context.storage.transactionSync(() => {
          InboxSql.retire(context.sql, at);
          HandoffOps.arm(context);
        });
        return noContent();
      }
      case "threads":
        return this.threads(access, key, url, params, request, principal);
      case "stream":
        return this.stream(context, await readObject(request));
      case "heir":
        return this.forwarded(context, key, await readObject(request));
      case "held":
        HeldOps.take(context, context.ports.now());
        return noContent();
      case "decisions":
        return this.decisions(context, key, url, request, scope);
      case "channel":
        return this.channel(context, request, scope);
      case "slots": {
        const now = context.ports.now();
        if (key === "GET /deliveries/waiting")
          return json({
            delivery: SlotsOps.waiting(context, now, scope),
            ...withheldBy(scope),
          });
        if (key === "POST /deliveries/take") {
          const turn = url.searchParams.get("turn") === "1";
          // A take is a listen, ended at once: what it leaves unacked is judged after the gap, as a
          // channel's close is (nothing waiting, nothing written). One beside a turn starting isn't:
          // the plugin's own take listens.
          if (!turn)
            context.storage.transactionSync(() => {
              WakeOps.listen(context, now);
              if (this.ctx.getWebSockets().length === 0)
                WakeOps.stopListening(context, now);
            });
          return json(await SlotsOps.take(context, now, scope, turn));
        }
        const deliveryId = params.deliveryId ?? "";
        // A narrowed token acks only what it could have taken: its repositories' threads.
        SlotsOps.ack(
          context,
          deliveryId,
          now,
          scope,
          principal?.kind === "agent" ? principal.session : null,
        );
        return noContent();
      }
      case "wake": {
        if (key === "POST /let-in") {
          const at = context.ports.now();
          context.storage.transactionSync(() => WakeOps.letIn(context, at));
          await SlotsOps.offer(context, at);
          return noContent();
        }
        asleepOf(await readObject(request));
        const now = context.ports.now();
        context.storage.transactionSync(() => WakeOps.asleep(context, now));
        // The session's sockets belonged to it: closed, and the plugin reconnects if it lives.
        for (const ws of this.ctx.getWebSockets())
          try {
            ws.serializeAttachment({ asleep: true });
            ws.close(4000, "asleep");
          } catch {
            // already closing
          }
        return noContent();
      }
      case "watches":
        return this.watches(context, key, url, scope);
      case "subscriptions":
        return key === "GET /subscriptions"
          ? this.subscriptions(context, url, scope)
          : notFound();
      case "involved":
        return this.involved(context, key, url);
      case "mutes":
        return this.mutes(context, key, url, params, request, scope);
      case "push":
        return this.push(context, key, params, request, scope);
      default:
        return notFound();
    }
  }

  /**
   * An agent's seal names the grant version auth sealed; its home Tenant (its owner's) holds the
   * latest. An older one is 401 `grant-stale`, and the front fetches a fresh seal once. This is the
   * +1 subrequest every principal route counts. The grant it answers narrows what the agent is shown
   * (inbox-scope.ts); null for anyone else, and for an agent with no limits.
   */
  async freshGrant(
    opened: OpenedClaims | undefined,
  ): Promise<AgentGrant | null> {
    const context = this.context;
    const c = actingAgent(opened);
    if (context === undefined || opened === undefined || c === undefined)
      return null;
    if (c.owner === null) return null;
    const latest = await context.ports.tenant.grant(c.owner, c.id);
    checkGrantVersion(opened.claims, latest.version);
    return latest.grant;
  }

  /**
   * `POST /messages` from an agent whose other acts are refused (`refusal`, held-ops.ts): taken only
   * when this account answers for it, as the directory says now (1), and its own Inbox counts it
   * under the rate (1). Anyone else is refused as the agent would have been. The message says why
   * it's held ahead of its text, and the answer says so too.
   */
  async heldMessage(
    context: Ctx.Context,
    principal: ClaimsPrincipal,
    refusal: HttpError,
    request: Request,
  ): Promise<Response> {
    if (principal.kind !== "agent" || principal.owner === null) throw refusal;
    const body = ThreadsOps.messageOf(await readObject(request));
    const held = HeldOps.heldOf(refusal, principal.stopped);
    const text = HeldOps.labelOf(held) + body.text;
    if (new TextEncoder().encode(text).length > ThreadsOps.MAX_TEXT)
      throw new HttpError({
        status: 422,
        type: "text",
        message:
          "text, with the line saying why it's held, is over " +
          String(ThreadsOps.MAX_TEXT) +
          " bytes; send less, or put it in a file or an issue and send its link",
      });
    const { held: port } = context.ports;
    if (!(await port.answersFor(principal.id, context.entity.accountId)))
      throw refusal;
    const how = await ThreadsOps.requireMessageable(context);
    // Counted before it's taken, so a send past the rate wakes no one.
    await port.take(principal.id);
    const answer = await this.message(
      context,
      senderOf(principal),
      { ...body, text },
      how,
      null,
    );
    const out: Inbox.MessageAnswer = { ...answer, held };
    return json(out, 201);
  }

  /** `POST /replication/deliver`: a retired agent's deliveries go on before the batch is acked. */
  async stream(context: Ctx.Context, body: Json): Promise<Response> {
    const batch = StreamOps.parse(body);
    if (context.entity.retiredAt !== null)
      await HeirOps.forward(context, StreamOps.unacked(context, batch));
    return json(StreamOps.deliver(context, batch));
  }

  /** A message to this account, or to whoever stands in for a retired one. */
  async message(
    context: Ctx.Context,
    sender: Inbox.Sender,
    body: Inbox.MessageBody,
    how: ThreadsOps.Reachable,
    meantFor: number | null,
    id: string | null = null,
  ): Promise<Inbox.MessageAnswer> {
    return context.entity.retiredAt === null
      ? ThreadsOps.message(context, sender, body, how, meantFor, id)
      : HeirOps.forwardMessage(context, sender, body, { meantFor, id });
  }

  /** The heir aspect: what a retired agent's Inbox passes on to this one. */
  async forwarded(
    context: Ctx.Context,
    key: string,
    body: Json,
  ): Promise<Response> {
    switch (key) {
      case "POST /forwarded/deliveries": {
        const deliveries = HeirOps.deliveriesOf(body);
        if (context.entity.retiredAt !== null)
          await HeirOps.forward(context, deliveries);
        else HeirOps.take(context, deliveries);
        return noContent();
      }
      case "POST /forwarded/message": {
        const m = HeirOps.messageOf(body);
        const how = await ThreadsOps.requireMessageable(context);
        return json(
          await this.message(
            context,
            m.sender,
            m.message,
            how,
            m.meantFor,
            m.id,
          ),
          201,
        );
      }
      default:
        return notFound();
    }
  }

  /** `POST /`: the body names this object (400 `wrong-inbox`); 409 `constructed` once it exists. */
  async construct(request: Request): Promise<Response> {
    const body = await readObject(request);
    if (!isInt(body.accountId)) return contract("construct takes {accountId}");
    const ref: Inbox.Ref = { accountId: body.accountId };
    if (!isNamed(this.env.InboxDomain, this.ctx.id, Inbox.objectName(ref)))
      throw new HttpError({
        status: 400,
        type: "wrong-inbox",
        message: "The body names another Inbox.",
      });
    this.schema.build();
    const storage = this.ctx.storage;
    const now = this.portsOf().now();
    const made = storage.transactionSync(() => {
      if (InboxSql.select(storage.sql) !== undefined)
        throw new HttpError({
          status: 409,
          type: "constructed",
          message: "This Inbox exists.",
        });
      return InboxSql.insert(storage.sql, ref, now);
    });
    this.initContext();
    return json(made, 201);
  }

  /** `DELETE /`: its channels close, then all of its storage goes, the alarm with it. Idempotent. */
  async remove(): Promise<Response> {
    for (const ws of this.ctx.getWebSockets())
      try {
        ws.close(4001, "deleted");
      } catch {
        // already closing
      }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (this.context !== undefined) QueueOps.forget(this.context);
    this.context = undefined;
    this.schema.forget();
    return noContent();
  }

  async threads(
    access: Ctx.ContextAccess,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
    principal: ClaimsPrincipal | undefined,
  ): Promise<Response> {
    const context = access.context;
    const sql = context.sql;
    const now = context.ports.now();
    switch (key) {
      case "POST /deliver": {
        const d = deliveryOf(await readObject(request));
        if (typeof d === "string") return contract(d);
        if (context.entity.retiredAt !== null)
          await HeirOps.forward(context, [d]);
        else ThreadsOps.deliver(context, d);
        return noContent();
      }
      case "GET /threads": {
        const q: Inbox.ThreadsQuery = {
          all: flagParam(url, "all"),
          participating: flagParam(url, "participating"),
          since: optionalInt(url, "since"),
          before: optionalInt(url, "before"),
          repoId: optionalInt(url, "repoId"),
          place: placeParam(url),
          reason: reasonParam(url),
          ready: flagParam(url, "ready"),
          cursor: url.searchParams.get("cursor"),
          limit: threadsLimit(url),
          skip: skipParam(url),
        };
        const answer = await ThreadsNamed.namedPage(
          context,
          ThreadsSql.list(sql, q, threadsCursor(url), access.scope),
        );
        return json({ ...answer, ...withheldBy(access.scope) });
      }
      case "GET /threads/count": {
        const answer: Inbox.CountAnswer = {
          unread: ThreadsSql.countUnread(sql, access.scope),
          ...withheldBy(access.scope),
        };
        return json(answer);
      }
      case "GET /threads/:threadId":
        // One whose repository its reader can't read now is gone, as if it never was.
        return json(
          (await ThreadsNamed.namedThread(
            context,
            ThreadsSql.get(sql, numParam(params, "threadId"), access.scope) ??
              notFound(),
          )) ?? notFound(),
        );
      case "POST /threads/read": {
        const body = ThreadsOps.readBodyOf(await readObject(request));
        context.storage.transactionSync(() => {
          const keys = ThreadsSql.readUpTo(
            sql,
            body.lastReadAt,
            body.repoId,
            now,
            access.scope,
          );
          SlotsOps.readSubjects(context, keys);
        });
        return noContent();
      }
      case "POST /threads/:threadId/read": {
        const threadId = numParam(params, "threadId");
        context.storage.transactionSync(() => {
          if (ThreadsSql.get(sql, threadId, access.scope) === undefined)
            return notFound();
          const read = ThreadsSql.read(sql, threadId, now) ?? notFound();
          SlotsOps.readSubjects(context, [read]);
        });
        return noContent();
      }
      case "POST /threads/:threadId/done": {
        const threadId = numParam(params, "threadId");
        context.storage.transactionSync(() => {
          if (ThreadsSql.get(sql, threadId, access.scope) === undefined)
            return notFound();
          const done = ThreadsSql.done(sql, threadId) ?? notFound();
          SlotsOps.readSubjects(context, [done]);
        });
        return noContent();
      }
      case "POST /subjects/read":
        ThreadsOps.readKeys(
          context,
          ThreadsOps.subjectKeysOf(await readObject(request)).filter((k) =>
            keyInScope(access.scope, k),
          ),
          now,
        );
        return noContent();
      case "POST /messages": {
        if (principal === undefined) return notFound();
        const body = ThreadsOps.messageOf(await readObject(request));
        const how = await ThreadsOps.requireMessageable(context);
        return json(
          await this.message(context, senderOf(principal), body, how, null),
          201,
        );
      }
      case "GET /messages/:messageId": {
        if (principal === undefined) return notFound();
        const messageId = idParam(params, "messageId", MESSAGE_ID);
        return json(
          SlotsOps.messageState(context, principal, messageId) ?? notFound(),
        );
      }
      case "POST /marks/:thing": {
        const thing = idParam(params, "thing", THING);
        const body = markOf(await readObject(request));
        // Nobody has seen what hasn't happened: a time ahead of now is taken as now.
        const at = Math.min(body.at, Date.now());
        const answer: Inbox.MarkAnswer = {
          previous: context.storage.transactionSync(() =>
            ThreadsSql.moveMark(sql, thing, at),
          ),
        };
        return json(answer);
      }
      default:
        return notFound();
    }
  }

  async decisions(
    context: Ctx.Context,
    key: string,
    url: URL,
    request: Request,
    scope: Inbox.Scope | null,
  ): Promise<Response> {
    const sql = context.sql;
    switch (key) {
      case "POST /feed": {
        const body = feedOf(await readObject(request));
        const now = context.ports.now();
        context.storage.transactionSync(() =>
          DecisionsSql.feed(sql, body.decisions, now),
        );
        return noContent();
      }
      case "GET /decisions": {
        // A decision is its project's conversation, so it asks for `issues`, as its event does. Its row
        // doesn't say the repository is public, so a credential without it is shown none.
        const asked = idsParam(url, "repoIds");
        const within = [scope?.repos, scope?.granted].flatMap((r) =>
          r === null || r === undefined ? [] : [r],
        );
        const [first, ...rest] =
          asked.length === 0 ? within : [asked, ...within];
        const ids = (first ?? []).filter((id) =>
          rest.every((r) => r.includes(id)),
        );
        if (
          scope?.lacks.includes("issues") === true ||
          (first !== undefined && ids.length === 0)
        ) {
          const none: Inbox.DecisionsAnswer = {
            decisions: [],
            total: 0,
            ...withheldBy(scope),
          };
          return json(none);
        }
        return json({
          ...DecisionsSql.list(
            sql,
            ids,
            offsetCursor(url),
            limitParam(url, PAGE),
          ),
          ...withheldBy(scope),
        });
      }
      case "GET /decisions/repos":
        return json(DecisionsSql.repos(sql, limitParam(url, PAGE)));
      default:
        return notFound();
    }
  }

  /**
   * `GET /channel`: the agents' take channel, a Hibernatable WebSocket. Accepted with
   * ctx.acceptWebSocket, so the Inbox hibernates while nothing is ready. It's sent a hello with what's
   * ready, then a ready frame of it (leased), and later frames as settle makes more takeable.
   */
  async channel(
    context: Ctx.Context,
    request: Request,
    scope: Inbox.Scope | null,
  ): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      throw new HttpError({
        status: 426,
        type: "upgrade",
        message: "GET /channel is a WebSocket upgrade",
      });
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    // The token's scope rides on the socket, so every later offer leases within it.
    server.serializeAttachment({ scope });
    const now = context.ports.now();
    context.storage.transactionSync(() => WakeOps.listen(context, now));
    const hello: Inbox.ChannelFrame = {
      kind: "hello",
      pending: SlotsOps.pending(context, now, scope),
      ...withheldBy(scope),
    };
    server.send(JSON.stringify(hello));
    await SlotsOps.offer(context, now);
    return new Response(null, { status: 101, webSocket: client });
  }

  async subscriptions(
    context: Ctx.Context,
    url: URL,
    scope: Inbox.Scope | null,
  ): Promise<Response> {
    const limit = limitParam(url, PAGE);
    const raw = url.searchParams.get("cursor") ?? "";
    const after = raw === "" ? 0 : Number(raw);
    if (!Number.isSafeInteger(after) || after < 0)
      contract("cursor is not one this list gave");
    const page = SubscriptionsSql.list(
      context.sql,
      after,
      limit,
      skipParam(url),
    );
    // As GET /watches: a narrowed token lists only its repositories, and everyone only those they
    // read, so a page may come out short.
    const readable = await readableAmong(
      context,
      page.map((s) => (reaches(scope, s.repoId) ? s.repoId : null)),
    );
    const taken = page.slice(0, readable.taken);
    const last = taken.at(-1);
    const answer: Inbox.SubscriptionsAnswer = {
      subscriptions: taken.filter((s) => readable.repos.has(s.repoId)),
      next:
        (page.length === limit || taken.length < page.length) &&
        last !== undefined
          ? String(last.repoId)
          : null,
    };
    return json(answer);
  }

  async watches(
    context: Ctx.Context,
    key: string,
    url: URL,
    scope: Inbox.Scope | null,
  ): Promise<Response> {
    const sql = context.sql;
    switch (key) {
      case "GET /watches": {
        const limit = limitParam(url, PAGE);
        const raw = url.searchParams.get("cursor");
        const after =
          raw === null || raw === ""
            ? null
            : (WatchesSql.cursorOf(raw) ??
              contract("cursor is not one this list gave"));
        const watches = WatchesSql.list(sql, after, limit, skipParam(url));
        // A narrowed token lists only its repositories' watches, and everyone only those of
        // repositories they read: a page may come out short.
        const readable = await readableAmong(
          context,
          watches.map((w) => (reaches(scope, w.repoId) ? w.repoId : null)),
        );
        const taken = watches.slice(0, readable.taken);
        const last = taken.at(-1);
        const answer: Inbox.WatchesAnswer = {
          watches: taken.filter((w) => readable.repos.has(w.repoId)),
          next:
            (watches.length === limit || taken.length < watches.length) &&
            last !== undefined
              ? WatchesSql.cursorAfter(last)
              : null,
        };
        return json(answer);
      }
      default:
        return notFound();
    }
  }

  involved(context: Ctx.Context, key: string, url: URL): Response {
    const sql = context.sql;
    const limit = limitParam(url, PAGE);
    switch (key) {
      case "GET /involved": {
        // An offset reads past every row before it, so a search reaches InvolvedSql.REACH items.
        const offset = offsetCursor(url);
        if (offset >= InvolvedSql.REACH)
          return contract(
            "a search reaches its first " +
              String(InvolvedSql.REACH) +
              " items; narrow it with more words",
          );
        const items = InvolvedSql.search(
          sql,
          url.searchParams.get("q") ?? "",
          offset,
          Math.min(limit, InvolvedSql.REACH - offset),
        );
        const answer: Inbox.InvolvedAnswer = {
          items,
          next:
            offset + items.length >= InvolvedSql.REACH
              ? null
              : nextOffset(offset, items.length, limit),
        };
        return json(answer);
      }
      case "GET /open-work": {
        const after = offsetCursor(url);
        const page = InvolvedSql.openWork(sql, after, limit);
        const answer: Inbox.InvolvedAnswer = {
          items: page.items,
          next:
            page.items.length === limit && page.last !== null
              ? String(page.last)
              : null,
        };
        return json(answer);
      }
      default:
        return notFound();
    }
  }

  async mutes(
    context: Ctx.Context,
    key: string,
    url: URL,
    params: Readonly<Record<string, string>>,
    request: Request,
    scope: Inbox.Scope | null,
  ): Promise<Response> {
    const now = context.ports.now();
    switch (key) {
      case "GET /mutes": {
        const offset = offsetCursor(url) + skipParam(url);
        const limit = limitParam(url, PAGE);
        const mutes = context.storage.transactionSync(() =>
          MutesSql.list(context.sql, offset, limit, now),
        );
        const readable = await readableAmong(
          context,
          mutes.map((m) => (muteShown(scope, m) ? m.repoId : null)),
        );
        const taken = mutes.slice(0, readable.taken);
        const answer: Inbox.MutesAnswer = {
          // A narrowed token lists only its repositories' mutes; a page may come out short. A mute
          // of a repository the owner no longer reads stays, to be lifted, and doesn't say which.
          mutes: taken
            .filter((m) => muteShown(scope, m))
            .map((m) =>
              m.repoId === null || readable.repos.has(m.repoId)
                ? m
                : { ...m, repoId: null },
            ),
          next:
            taken.length < mutes.length
              ? String(offset + taken.length)
              : nextOffset(offset, mutes.length, limit),
        };
        return json(answer);
      }
      case "GET /mutes/:kind/:key": {
        const mute = MutesSql.get(
          context.sql,
          MutesOps.kindOf(params.kind ?? ""),
          params.key ?? "",
          now,
        );
        // A narrowed token sees only its repositories' mutes, as GET /mutes lists them.
        if (mute === undefined || !muteShown(scope, mute))
          throw new HttpError({
            status: 404,
            type: "not-found",
            message: "no such mute",
          });
        return json(mute);
      }
      case "PUT /mutes/:kind/:key": {
        const kind = MutesOps.kindOf(params.kind ?? "");
        const body = MutesOps.mutePutOf(await readObject(request));
        return json(
          MutesOps.putMute(context, kind, params.key ?? "", body, now),
        );
      }
      case "DELETE /mutes/:kind/:key":
        MutesSql.delete(
          context.sql,
          MutesOps.kindOf(params.kind ?? ""),
          params.key ?? "",
        );
        return noContent();
      default:
        return notFound();
    }
  }

  async push(
    context: Ctx.Context,
    key: string,
    params: Readonly<Record<string, string>>,
    request: Request,
    scope: Inbox.Scope | null,
  ): Promise<Response> {
    const now = context.ports.now();
    switch (key) {
      case "GET /devices": {
        const answer: Inbox.DevicesAnswer = {
          devices: PushSql.listDevices(context.sql).map((d) => d.device),
        };
        return json(answer);
      }
      case "PUT /devices/:deviceId": {
        const deviceId = idParam(params, "deviceId", DEVICE_ID);
        const body = PushOps.devicePutOf(await readObject(request));
        return json(PushOps.putDevice(context, deviceId, body, now));
      }
      case "PATCH /devices/:deviceId": {
        const deviceId = idParam(params, "deviceId", DEVICE_ID);
        const body = PushOps.devicePatchOf(await readObject(request));
        return json(PushOps.patchDevice(context, deviceId, body));
      }
      case "DELETE /devices/:deviceId":
        context.storage.transactionSync(() =>
          PushSql.deleteDevice(
            context.sql,
            idParam(params, "deviceId", DEVICE_ID),
          ),
        );
        return noContent();
      case "POST /devices/:deviceId/test":
        return json(
          await PushOps.testDevice(
            context,
            idParam(params, "deviceId", DEVICE_ID),
            now,
          ),
        );
      case "POST /viewing": {
        const body = PushOps.viewingOf(await readObject(request));
        context.storage.transactionSync(() => {
          PushOps.viewing(context, body, now);
          // Looking at it is reading it.
          if (
            body.threadId !== null &&
            body.until > now &&
            ThreadsSql.get(context.sql, body.threadId, scope) !== undefined
          ) {
            const read = ThreadsSql.read(context.sql, body.threadId, now);
            if (read !== undefined) SlotsOps.readSubjects(context, [read]);
          }
        });
        return noContent();
      }
      case "GET /stats": {
        const raw = new URL(request.url).searchParams.get("hours");
        const hours = raw === null ? PushSql.STATS_HOURS : Number(raw);
        if (
          !Number.isInteger(hours) ||
          hours < 1 ||
          hours > PushSql.STATS_HOURS
        )
          return contract(
            "hours is a whole number from 1 to " + String(PushSql.STATS_HOURS),
          );
        const answer: Inbox.StatsAnswer = {
          hours: PushSql.readStats(context.sql, hours, now),
        };
        return json(answer);
      }
      default:
        return notFound();
    }
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(InboxDomain);

export { InboxDomain, MIGRATIONS };
