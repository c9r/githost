// The Session Domain's Durable Object (backend-domain): one MCP session, named by its random id.
// Its routes are routes.ts SESSION_ROUTES; each accepts mcp's own service claims for `session`, on
// the seal of the request it serves, and nothing else.
//
// The edge, in order: open the claims (addressed to mcp, the Worker this object belongs to) and
// require S(mcp, session) acting `on` a principal's seal; a session not yet open answers 404 to
// everything but `POST /`; past that, a seal whose subject isn't the principal that opened the
// session gets 404 too, so a session id lifted from one person's client tells another nothing;
// errors become responses; an unread body is drained; the alarm is set to the next thing due.
//
// Interleaving
// - await getAuthClaims (crypto.subtle.verify, twice: the service claim and its seal): not storage,
//   so the input gate opens and another request may run. initContext reads the row after it.
// - await storage.getAlarm / setAlarm / deleteAlarm / deleteAll: storage, so the input gate holds.
// - Every write is one SQL statement, so nothing interleaves inside a write.
import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
  type Principal,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { Schema } from "@githost/lib/migrate";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { SESSION_ACCEPT } from "../routes.ts";
import * as SessionSql from "./session-sql.ts";
import * as Session from "./session.ts";
import { meterRows } from "@githost/lib/row-meter";

type SessionRouting = Routing<Env>;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const sessionNotFound = (): never => {
  throw new HttpError({
    status: 404,
    type: "session-not-found",
    message: "No such session",
  });
};

const methodNotAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method not allowed",
  });
};

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/**
 * The session's context, if it's open: its schema is checked once per wake (lib/migrate.ts
 * Schema), and a session nobody opened has none, so reaching it writes nothing.
 */
function initSessionContext(
  domain: SessionDomain,
): Session.Context | undefined {
  const sql = domain.ctx.storage.sql;
  if (!domain.schema.built()) {
    domain.context = undefined;
    return undefined;
  }
  const entity = SessionSql.select(sql);
  if (entity === undefined) {
    domain.context = undefined;
    return undefined;
  }
  domain.context = {
    env: domain.env,
    state: domain.ctx,
    storage: domain.ctx.storage,
    sql,
    entity,
  };
  return domain.context;
}

/** The principal the request acts for: S(mcp, session) on a principal's seal, or refused. */
async function callerOf(
  env: Env,
  request: Request,
  now: number,
): Promise<Principal> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const service = requireService(
    await getAuthClaims(request, {
      keys,
      self: "mcp",
      now,
      // The connection's own state, which a stopped agent needs to read: it changes nothing else.
      whileStopped: () => true,
    }),
    SESSION_ACCEPT,
  );
  const { acting } = service;
  if (acting.kind === "on")
    switch (acting.claims.kind) {
      case "user":
      case "agent":
      case "connector":
        return acting.claims;
      case "runner":
      case "job":
        break;
    }
  throw new HttpError({
    status: 403,
    type: "service-refused",
    message: "A session is read on a principal's seal",
  });
}

function readObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return contract("The body isn't JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return contract("The body isn't a JSON object");
  return Object.fromEntries(Object.entries(value));
}

function openOf(
  body: Record<string, unknown>,
  name: string | undefined,
): Session.Ref & Session.Open {
  const { sessionId, clientName, drawsViews } = body;
  // The object's own name, where the runtime gives it, must be the id the body names.
  if (
    typeof sessionId !== "string" ||
    !Session.isSessionId(sessionId) ||
    (name !== undefined && name !== sessionId)
  )
    return contract("sessionId must be this session's id");
  if (typeof clientName !== "string")
    return contract("clientName must be a string");
  if (typeof drawsViews !== "boolean")
    return contract("drawsViews must be a boolean");
  return {
    sessionId,
    clientName: clientName.slice(0, Session.MAX_CLIENT_NAME),
    drawsViews,
  };
}

const BINDING_USES: readonly Session.BindingUse[] = ["view-mark-seen"];

function isBindingUse(v: unknown): v is Session.BindingUse {
  return BINDING_USES.some((use) => use === v);
}

function bindingPutOf(body: Record<string, unknown>): Session.BindingPut {
  const { use, payload, expiresAt } = body;
  if (!isBindingUse(use))
    return contract("use must be one of " + BINDING_USES.join(", "));
  if (
    typeof payload !== "string" ||
    new TextEncoder().encode(payload).length > Session.MAX_BINDING_PAYLOAD
  )
    return contract(
      "payload must be text of at most " +
        String(Session.MAX_BINDING_PAYLOAD) +
        " bytes",
    );
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt))
    return contract("expiresAt must be a time in ms");
  return { use, payload, expiresAt };
}

/**
 * @route POST /
 */
async function postSession(
  domain: SessionDomain,
  routing: SessionRouting,
  caller: Principal,
  now: number,
): Promise<Response> {
  const open = openOf(
    readObject(await routing.request.text()),
    domain.ctx.id.name,
  );
  // The body was read: the input gate may have opened, so the row is read now, not before.
  if (initSessionContext(domain) !== undefined)
    throw new HttpError({
      status: 409,
      type: "constructed",
      message: "The session is open already",
    });
  domain.schema.build();
  const entity = SessionSql.insert(
    domain.ctx.storage.sql,
    { ...open, principalId: caller.id, kind: caller.kind },
    now,
  );
  initSessionContext(domain);
  return json(entity, 201);
}

/**
 * @route POST /seen
 */
function postSessionSeen(
  context: Session.Context,
  routing: SessionRouting,
  now: number,
): Response {
  if (!isPathEnd(routing.path)) return sessionNotFound();
  if (now - context.entity.lastSeen >= Session.SEEN_WRITE_MS)
    context.entity = SessionSql.touch(context.sql, context.entity, now);
  return json(context.entity);
}

/**
 * @route PUT /bindings/:bindingId
 */
async function putSessionBinding(
  context: Session.Context,
  routing: SessionRouting & { readonly bindingId: string },
  now: number,
): Promise<Response> {
  const put = bindingPutOf(readObject(await routing.request.text()));
  const binding = SessionSql.putBinding(
    context.sql,
    { sessionId: context.entity.sessionId, bindingId: routing.bindingId },
    put,
    now,
  );
  return json(binding);
}

/**
 * @route GET /bindings/:bindingId
 */
function getSessionBinding(
  context: Session.Context,
  routing: SessionRouting & { readonly bindingId: string },
  now: number,
): Response {
  const binding = SessionSql.binding(
    context.sql,
    { sessionId: context.entity.sessionId, bindingId: routing.bindingId },
    now,
  );
  if (binding === undefined)
    throw new HttpError({
      status: 404,
      type: "binding-not-found",
      message: "No such binding, or it expired",
    });
  return json(binding);
}

/**
 * @route /bindings
 */
async function routeSessionBindings(
  context: Session.Context,
  routing: SessionRouting,
  now: number,
): Promise<Response> {
  const [bindingId, path] = nextPathSegment(routing.path);
  if (
    bindingId === undefined ||
    !Session.BINDING_ID.test(bindingId) ||
    !isPathEnd(path)
  )
    return sessionNotFound();
  const at = { ...routing, path, bindingId };
  switch (routing.request.method) {
    case "PUT":
      return await putSessionBinding(context, at, now);
    case "GET":
      return getSessionBinding(context, at, now);
    default:
      return methodNotAllowed();
  }
}

/**
 * @route /
 */
async function routeSessionDomain(
  domain: SessionDomain,
  routing: SessionRouting,
  now: number,
): Promise<Response> {
  const caller = await callerOf(domain.env, routing.request, now);
  const [segment, path] = nextPathSegment(routing.path);
  if (segment === undefined) {
    if (routing.request.method !== "POST") return methodNotAllowed();
    return await postSession(domain, routing, caller, now);
  }
  // The claims are open: the gate opened at their verify, so the row is read after it.
  const context = initSessionContext(domain);
  // Not open, or opened by someone else: the same 404, so an id says nothing about whose it is.
  if (context === undefined || context.entity.principalId !== caller.id)
    return sessionNotFound();
  switch (segment) {
    case "seen":
      if (routing.request.method !== "POST") return methodNotAllowed();
      return postSessionSeen(context, { ...routing, path }, now);
    case "bindings":
      return await routeSessionBindings(context, { ...routing, path }, now);
    default:
      return sessionNotFound();
  }
}

/**
 * When the alarm should next run: the idle expiry, or a binding's expiry before it.
 */
function alarmDue(context: Session.Context): number {
  const idle = context.entity.lastSeen + Session.SESSION_IDLE_MS;
  const binding = SessionSql.nextBindingExpiry(context.sql);
  return binding === undefined ? idle : Math.min(idle, binding);
}

/** Arm the alarm for what's next due, if it isn't armed for it already. */
async function scheduleSessionAlarm(context: Session.Context): Promise<void> {
  const due = alarmDue(context);
  // Storage: the input gate holds across both awaits.
  if ((await context.storage.getAlarm()) !== due)
    await context.storage.setAlarm(due);
}

export class SessionDomain extends DurableObject<Env> {
  declare ctx: DurableObjectState<{}>;
  declare env: Env;

  context: Session.Context | undefined;
  /** The schema, checked once per wake (lib/migrate.ts Schema). */
  readonly schema: Schema;

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.context = undefined;
    this.schema = new Schema(ctx.storage, SessionSql.migrations);
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const routing: SessionRouting = {
      env: this.env,
      url,
      path: url.pathname,
      request,
    };
    try {
      let response: Response;
      try {
        response = await routeSessionDomain(this, routing, Date.now());
      } catch (error) {
        if (!(error instanceof HttpError) || error.status === 500)
          console.error(error);
        response = toHttpErrorResponse(error);
      } finally {
        // An unread body holds resources whether the route answered or threw.
        if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      }
      return response;
    } finally {
      // After every request the alarm is armed for what's next due (storage awaits only).
      if (this.context !== undefined) await scheduleSessionAlarm(this.context);
    }
  }

  /**
   * The idle expiry, bounded per turn: expired bindings go BINDING_SWEEP at a time, and the
   * session goes whole once it's been unused for SESSION_IDLE_MS.
   */
  override async alarm(): Promise<void> {
    const context = initSessionContext(this);
    if (context === undefined) return;
    const now = Date.now();
    if (now >= context.entity.lastSeen + Session.SESSION_IDLE_MS) {
      // Nothing outside this object names a session, so its storage is all there is to delete.
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.context = undefined;
      this.schema.forget();
      return;
    }
    const swept = SessionSql.sweepBindings(
      context.sql,
      now,
      Session.BINDING_SWEEP,
    );
    // More expired than one turn takes: come back at once for the rest.
    if (swept === Session.BINDING_SWEEP) await this.ctx.storage.setAlarm(now);
    else await scheduleSessionAlarm(context);
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(SessionDomain);
