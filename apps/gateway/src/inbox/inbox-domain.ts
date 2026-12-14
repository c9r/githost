// The Inbox Domain (backend-domain): a principal's notifications, its agents' channel, its devices
// and mutes, rebuilt beside `Inbox` (src/events/inbox.ts) until its cutover (program
// projects/platform/notebooks/inbox-domain.md). Nothing calls it yet.
//
// Construction is explicit: `POST /` with service claims, by the Account's create. Until then every
// route answers 404 and nothing is written. Past the gate every function takes `Inbox.Context`.
//
// Interleaving
// - await getAuthClaims (fetch): verifies the seal, no storage. Nothing read before it.
// - await route (fetch): each route's own awaits are accounted for in its aspect.
// - await request.body.pipeTo (fetch): drains an unread body after the route; nothing after it
//   relies on state read before.
// - await QueueOps.scheduleNextAlarm (fetch, alarm): storage calls, which keep the input gate shut.
// - await QueueOps.drain (alarm): the alarm isn't re-entrant; requests run meanwhile, and each
//   message's receiver accounts for its own awaits.
// - await storage.deleteAll / deleteAlarm (deleteInbox): after them the cached context is cleared,
//   so a request that ran meanwhile and read it can't write through it again (its next init finds
//   no entity row).
import type { DurableObjectState } from "@cloudflare/workers-types";
import { CEILINGS } from "../ceilings";
import { budgetEntryPoints, CountedDurableObject } from "../counted";
import type { Env } from "../env";
import { applyAspectMigrations } from "../migrate";
import * as QueueOps from "../queue/queue-ops";
import * as QueueSql from "../queue/queue-sql";
import { HttpError, toHttpErrorResponse } from "../util/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "../util/routing";
import type * as Inbox from "./inbox";
import { objectName } from "./inbox";
import * as InboxActor from "./inbox-actor";
import {
  readJson,
  requireOwnerOrService,
  requireService,
} from "./inbox-access";
import { getAuthClaims, type Claims } from "./inbox-auth";
import * as InboxSql from "./inbox-sql";
import * as MutesDomain from "./mutes/mutes-domain";
import * as MutesSql from "./mutes/mutes-sql";

export class InboxDomain extends CountedDurableObject<Env> {
  static {
    budgetEntryPoints(this, CEILINGS.InboxDomain);
  }

  // Public, so the Domain's functions outside the class can reach them (backend-domain).
  declare ctx: DurableObjectState<{}>;
  declare env: Env;

  /** The loaded context, once the entity row exists. */
  context: Inbox.Context | undefined = undefined;

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const routing: Routing = {
      env: this.env,
      url,
      path: url.pathname,
      request,
    };
    try {
      let response: Response;
      try {
        response = await routeInboxDomain(this, routing);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status === 500)
          console.error(error);
        response = toHttpErrorResponse(error);
      } finally {
        if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
      }
      return response;
    } finally {
      if (this.context !== undefined)
        await QueueOps.scheduleNextAlarm(this.context, Date.now());
    }
  }

  override async alarm(): Promise<void> {
    const context = initInboxDomain(this);
    if (context === undefined) return;
    try {
      await QueueOps.drain(context, {
        entity: objectName(context.entity),
        receive: InboxActor.receive,
        policies: InboxActor.policies,
      });
    } finally {
      await QueueOps.scheduleNextAlarm(context, Date.now());
    }
  }
}

/** Every aspect's migrations, in order: the composing aspect's first. */
const MIGRATIONS = [
  ...InboxSql.migrations,
  ...QueueSql.migrations,
  ...MutesSql.migrations,
];

/**
 * The context, if this Inbox was constructed (its entity row exists); undefined otherwise, and then
 * nothing is written: an object never constructed has no tables, the entity read finds none, and
 * the migrations don't run.
 */
function initInboxDomain(domain: InboxDomain): Inbox.Context | undefined {
  if (domain.context !== undefined) return domain.context;
  const entity = InboxSql.select(domain.ctx.storage.sql);
  if (entity === undefined) return undefined;
  applyInboxMigrations(domain);
  return initInboxContext(domain, entity);
}

/** Every aspect's migrations, idempotently: on wake, and in construction before the insert. */
function applyInboxMigrations(domain: InboxDomain): void {
  applyAspectMigrations(domain.ctx.storage, MIGRATIONS);
}

/**
 * Cache the context for an entity read from the row: never one made up before the row exists
 * (lead's review of Tenant piece 1, point 1: a failed insert would leave a phantom cached).
 */
function initInboxContext(
  domain: InboxDomain,
  entity: Inbox.Val,
): Inbox.Context {
  const context: Inbox.Context = {
    env: domain.env,
    state: domain.ctx,
    storage: domain.ctx.storage,
    sql: domain.ctx.storage.sql,
    entity,
    activeStream: undefined,
  };
  domain.context = context;
  return context;
}

// ---- routes ----

/**
 * @route /
 */
async function routeInboxDomain(
  domain: InboxDomain,
  routing: Routing,
): Promise<Response> {
  const claims = await getAuthClaims(
    routing.env,
    routing.request,
    domain.ctx.id.name ?? domain.ctx.id.toString(),
  );
  return await routeInboxDomainFor(domain, routing, claims);
}

/**
 * The tree past the edge's verification, for `claims`. Exported for tests, which drive it with the
 * claims the verifier will mint until the verifier lands (inbox-auth.ts).
 *
 * @route /
 */
async function routeInboxDomainFor(
  domain: InboxDomain,
  routing: Routing,
  claims: Claims | undefined,
): Promise<Response> {
  const [segment, path] = nextPathSegment(routing.path);
  // Construction is the one route an object without its entity row answers.
  if (segment === undefined && routing.request.method === "POST")
    return await postInbox(domain, routing, claims);
  const context = initInboxDomain(domain);
  if (context === undefined)
    throw new HttpError({ status: 404, message: "Not found" });
  const access: Inbox.ContextAccess = { context, claims };
  switch (segment) {
    case undefined:
      return await routeInbox(domain, access, routing);
    case "mutes":
      return await MutesDomain.route(access, { ...routing, path });
    default:
      throw new HttpError({ status: 404, message: "Not found" });
  }
}

/**
 * @route /
 */
async function routeInbox(
  domain: InboxDomain,
  access: Inbox.ContextAccess,
  routing: Routing,
): Promise<Response> {
  if (!isPathEnd(routing.path))
    throw new HttpError({ status: 404, message: "Not found" });
  switch (routing.request.method) {
    case "GET":
      return getInbox(access);
    case "DELETE":
      return await deleteInbox(domain, access);
    default:
      throw new HttpError({ status: 405, message: "Method not allowed" });
  }
}

/**
 * Construction: the entity row, by the Account's create, with service claims. The body names this
 * object's own account, or it's refused. The migrations run, the row is inserted, and the context
 * is built from what the insert returned.
 *
 * @route POST /
 */
async function postInbox(
  domain: InboxDomain,
  routing: Routing,
  claims: Claims | undefined,
): Promise<Response> {
  requireService(claims, "construct");
  const def = parseInboxDef(await readJson(routing.request));
  if (!domain.env.InboxDomain.idFromName(objectName(def)).equals(domain.ctx.id))
    throw new HttpError({
      status: 400,
      type: "wrong-inbox",
      message: "The body names another account than this Inbox's",
    });
  if (initInboxDomain(domain) !== undefined)
    throw new HttpError({ status: 409, message: "Already constructed" });
  applyInboxMigrations(domain);
  const entity = InboxSql.insert(domain.ctx.storage.sql, def);
  const context = initInboxContext(domain, entity);
  return new Response(JSON.stringify(context.entity), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The entity: whose Inbox this is. The principal it's for, or a service call.
 *
 * @route GET /
 */
function getInbox(access: Inbox.ContextAccess): Response {
  requireOwnerOrService(access);
  return new Response(JSON.stringify(access.context.entity), {
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Deletion, a part of the Account's deletion saga: everything goes, then the alarm. Idempotent: an
 * Inbox already deleted answers 404 at the gate. It holds no external resources: devices are push
 * subscriptions the push service forgets when they stop answering.
 *
 * @route DELETE /
 */
async function deleteInbox(
  domain: InboxDomain,
  access: Inbox.ContextAccess,
): Promise<Response> {
  requireService(access.claims, "delete");
  await domain.ctx.storage.deleteAll();
  await domain.ctx.storage.deleteAlarm();
  domain.context = undefined;
  return new Response(null, { status: 204 });
}

/** A construction body, checked, its login lowercased: a 400 for anything else. */
function parseInboxDef(v: unknown): Inbox.Def {
  if (
    typeof v === "object" &&
    v !== null &&
    "accountId" in v &&
    typeof v.accountId === "number" &&
    Number.isSafeInteger(v.accountId) &&
    v.accountId > 0 &&
    "login" in v &&
    typeof v.login === "string" &&
    v.login !== ""
  )
    return { accountId: v.accountId, login: v.login.toLowerCase() };
  throw new HttpError({
    status: 400,
    type: "bad-body",
    message: "An Inbox is { accountId, login }",
  });
}

export { initInboxDomain, routeInboxDomainFor };
