// The Tenant Domain (backend-domain): a tenant's index, rebuilt beside `Tenant` (src/tenant.ts)
// until its cutover (program projects/platform/notebooks/tenant-domain.md). Nothing calls it yet.
//
// Construction is explicit: `POST /` with service claims, by the Account's create (or a sender's
// first delivery to a Tenant made before the switch). Until then every route answers 404 and
// nothing is written. Past the gate every function takes `Tenant.Context`.
//
// Interleaving
// - await getAuthClaims (fetch): verifies the seal, no storage. Nothing read before it.
// - await route (fetch): each route's own awaits are accounted for in its aspect.
// - await request.body.pipeTo (fetch): drains an unread body after the route; nothing after it
//   relies on state read before.
// - await QueueOps.scheduleNextAlarm (fetch, alarm): storage calls, which keep the input gate shut.
// - await QueueOps.drain (alarm): the alarm isn't re-entrant; requests run meanwhile, and each
//   message's receiver accounts for its own awaits.
// - await storage.deleteAll / deleteAlarm (deleteTenant): after them the cached context is cleared,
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
import * as DirectorySql from "./directory/directory-sql";
import * as ReachSql from "./reach/reach-sql";
import type * as Tenant from "./tenant";
import { objectName } from "./tenant";
import * as TenantActor from "./tenant-actor";
import { getAuthClaims, type Claims } from "./tenant-auth";
import * as TenantSql from "./tenant-sql";

export class TenantDomain extends CountedDurableObject<Env> {
  static {
    budgetEntryPoints(this, CEILINGS.TenantDomain);
  }

  // Public, so the Domain's functions outside the class can reach them (backend-domain).
  declare ctx: DurableObjectState<{}>;
  declare env: Env;

  /** The loaded context, once the entity row exists. */
  context: Tenant.Context | undefined = undefined;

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
        response = await routeTenantDomain(this, routing);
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
    const context = initTenantDomain(this);
    if (context === undefined) return;
    try {
      await QueueOps.drain(context, {
        entity: objectName(context.entity),
        receive: TenantActor.receive,
        policies: TenantActor.policies,
      });
    } finally {
      await QueueOps.scheduleNextAlarm(context, Date.now());
    }
  }
}

/** Every aspect's migrations, in order: the composing aspect's first. */
const MIGRATIONS = [
  ...TenantSql.migrations,
  ...QueueSql.migrations,
  ...DirectorySql.migrations,
  ...ReachSql.migrations,
];

/**
 * The context, if this Tenant was constructed (its entity row exists); undefined otherwise, and
 * then nothing is written: an object never constructed has no tables, so the entity read finds
 * nothing and the migrations don't run.
 */
function initTenantDomain(domain: TenantDomain): Tenant.Context | undefined {
  if (domain.context !== undefined) return domain.context;
  const entity = TenantSql.select(domain.ctx.storage.sql);
  if (entity === undefined) return undefined;
  migrateTenant(domain);
  return cacheTenantContext(domain, entity);
}

/** Apply every aspect's migrations: on wake, and in construction before the insert. */
function migrateTenant(domain: TenantDomain): void {
  applyAspectMigrations(domain.ctx.storage, MIGRATIONS);
}

/** Cache the context for an entity row that exists: read on wake, or returned by the insert. */
function cacheTenantContext(
  domain: TenantDomain,
  entity: Tenant.Val,
): Tenant.Context {
  const context: Tenant.Context = {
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

/**
 * Construct: migrate, insert the entity row, then cache the context from the row the insert
 * returned. If the insert throws, the migrations stay (they're idempotent) and nothing is cached,
 * so the object still answers 404 and construction can be tried again.
 */
function constructTenant(
  domain: TenantDomain,
  def: Tenant.Def,
): Tenant.Context {
  migrateTenant(domain);
  const entity = TenantSql.insert(domain.ctx.storage.sql, def);
  return cacheTenantContext(domain, entity);
}

// ---- routes ----

/**
 * @route /
 */
async function routeTenantDomain(
  domain: TenantDomain,
  routing: Routing,
): Promise<Response> {
  const claims = await getAuthClaims(
    routing.env,
    routing.request,
    domain.ctx.id.name ?? domain.ctx.id.toString(),
  );
  const [segment] = nextPathSegment(routing.path);
  if (segment === undefined && routing.request.method === "POST")
    return await postTenant(domain, routing, claims);
  const context = initTenantDomain(domain);
  if (context === undefined)
    throw new HttpError({ status: 404, message: "Not found" });
  const access: Tenant.ContextAccess = { context, claims };
  switch (segment) {
    case undefined:
      return await routeTenant(domain, access, routing);
    default:
      throw new HttpError({ status: 404, message: "Not found" });
  }
}

/**
 * @route /
 */
async function routeTenant(
  domain: TenantDomain,
  access: Tenant.ContextAccess,
  routing: Routing,
): Promise<Response> {
  if (!isPathEnd(routing.path))
    throw new HttpError({ status: 404, message: "Not found" });
  switch (routing.request.method) {
    case "GET":
      return getTenant(access);
    case "DELETE":
      return await deleteTenant(domain, access);
    default:
      throw new HttpError({ status: 405, message: "Method not allowed" });
  }
}

/**
 * Construction: the entity row, by the Account's create (or a sender's first delivery), with
 * service claims. The body names this object's own tenant, or it's refused.
 *
 * @route POST /
 */
async function postTenant(
  domain: TenantDomain,
  routing: Routing,
  claims: Claims | undefined,
): Promise<Response> {
  requireService(claims, "construct");
  const def = parseTenantDef(await readJson(routing.request));
  if (
    !domain.env.TenantDomain.idFromName(objectName(def)).equals(domain.ctx.id)
  )
    throw new HttpError({
      status: 400,
      type: "wrong-tenant",
      message: "The body names another tenant than this one",
    });
  if (initTenantDomain(domain) !== undefined)
    throw new HttpError({ status: 409, message: "Already constructed" });
  const context = constructTenant(domain, def);
  return new Response(JSON.stringify(context.entity), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The entity: which account this Tenant is for. Any caller with claims.
 *
 * @route GET /
 */
function getTenant(access: Tenant.ContextAccess): Response {
  if (access.claims === undefined)
    throw new HttpError({ status: 401, message: "Unauthorized" });
  return new Response(JSON.stringify(access.context.entity), {
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Deletion, a part of the Account's deletion saga: everything goes, then the alarm. Idempotent: a
 * Tenant already deleted answers 404 at the gate.
 *
 * @route DELETE /
 */
async function deleteTenant(
  domain: TenantDomain,
  access: Tenant.ContextAccess,
): Promise<Response> {
  requireService(access.claims, "delete");
  await domain.ctx.storage.deleteAll();
  await domain.ctx.storage.deleteAlarm();
  domain.context = undefined;
  return new Response(null, { status: 204 });
}

/** Service claims for `purpose`, or 401 (none) / 403 (anything else). */
function requireService(claims: Claims | undefined, purpose: string): void {
  if (claims === undefined)
    throw new HttpError({ status: 401, message: "Unauthorized" });
  if (claims.kind !== "service" || claims.purpose !== purpose)
    throw new HttpError({
      status: 403,
      message: "Only a service call for " + purpose + " may do this",
    });
}

/** A request's JSON body; 400 if it isn't JSON. */
async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "bad-body",
      message: "The body must be JSON",
    });
  }
}

/** A construction body, checked: a 400 for anything else (a caller of another version). */
function parseTenantDef(v: unknown): Tenant.Def {
  if (
    typeof v === "object" &&
    v !== null &&
    "tenantId" in v &&
    typeof v.tenantId === "number" &&
    Number.isSafeInteger(v.tenantId) &&
    v.tenantId > 0 &&
    "login" in v &&
    typeof v.login === "string" &&
    v.login !== "" &&
    "kind" in v &&
    (v.kind === "User" || v.kind === "Organization")
  )
    return { tenantId: v.tenantId, login: v.login, kind: v.kind };
  throw new HttpError({
    status: 400,
    type: "bad-body",
    message: "A Tenant is { tenantId, login, kind: User | Organization }",
  });
}

export { initTenantDomain, constructTenant, postTenant };
