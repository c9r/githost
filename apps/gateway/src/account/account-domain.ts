// The Account Domain (program notebooks/account-domain.md): one object per account, named "a" + its
// id, written fresh beside the old Account class (accounts/account.ts) and reached only behind the
// switch until the cutover. Built per the owner's backend-domain: construction is an explicit,
// authorized POST /; every other route answers 404 on an object never constructed and writes
// nothing, so a guessed or forged id allocates no state; past that gate every function takes the
// Context.
//
// Interleaving (do-convention.md §3): a request's awaits are the seal's open and mint and the
// token hash. Each route re-reads the entity after them (context.entity is reassigned by every
// write) and does its writes in the synchronous run that follows, so no write rests on a read from
// before an await. Queued work runs one message at a time (account-actor.ts).

import type { DurableObjectState } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { applyAspectMigrations } from "../migrate";
import * as CredentialDomain from "../credential/credential-domain";
import * as CredentialSql from "../credential/credential-sql";
import * as QueueOps from "../queue/queue-ops";
import * as QueueSql from "../queue/queue-sql";
import * as RateLimitDomain from "../ratelimit/ratelimit-domain";
import * as RateLimitSql from "../ratelimit/ratelimit-sql";
import { HttpError, toHttpErrorResponse } from "../util/http-error";
import type { Routing } from "../util/routing";
import { isPathEnd, nextPathSegment } from "../util/routing";
import * as Account from "./account";
import * as AccountActor from "./account-actor";
import * as AccountOps from "./account-ops";
import * as AccountSql from "./account-sql";

/** Every aspect's migrations, in order. Append only, per aspect. */
const ACCOUNT_DOMAIN_MIGRATIONS = [
  ...QueueSql.migrations,
  ...AccountSql.migrations,
  ...CredentialSql.migrations,
  ...RateLimitSql.migrations,
];

const NOT_FOUND = (): HttpError =>
  new HttpError({ status: 404, type: "not_found", message: "Not found" });
const METHOD_NOT_ALLOWED = (): HttpError =>
  new HttpError({
    status: 405,
    type: "method_not_allowed",
    message: "Method not allowed",
  });

export class AccountDomain extends DurableObject<Env> {
  // Public, as the skill's Domain declares them: the init and lifecycle functions beside the class
  // read them.
  declare ctx: DurableObjectState<{}>;
  declare env: Env;

  context: Account.Context | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.context = undefined;
  }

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
        response = await routeAccountDomain(this, routing);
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
    const context = initAccountDomain(this);
    if (context === undefined) return;
    try {
      await QueueOps.drain(context, {
        entity: context.selfName,
        policies: AccountActor.policies,
        receive: (access, message) =>
          AccountActor.receive(
            { context: access.context, claims: undefined },
            message,
          ),
      });
    } finally {
      await QueueOps.scheduleNextAlarm(context, Date.now());
    }
  }
}

/** This object's name: the id it was reached by (getByName). */
function selfNameOf(domain: AccountDomain): string {
  const name = domain.ctx.id.name;
  if (name === undefined)
    throw new HttpError({
      status: 500,
      message: "An Account object is reached by name",
    });
  return name;
}

/** Apply migrations and cache the Context (the wake path and the construction path both reach it). */
function initAccountContext(
  domain: AccountDomain,
  entity: Account.Val,
): Account.Context {
  applyAspectMigrations(domain.ctx.storage, ACCOUNT_DOMAIN_MIGRATIONS);
  domain.context = {
    env: domain.env,
    state: domain.ctx,
    storage: domain.ctx.storage,
    sql: domain.ctx.storage.sql,
    selfName: selfNameOf(domain),
    entity,
    activeStream: undefined,
  };
  return domain.context;
}

/** The Context if this object was constructed; undefined (and nothing written) if not. */
function initAccountDomain(domain: AccountDomain): Account.Context | undefined {
  if (domain.context !== undefined) return domain.context;
  const entity = AccountSql.select(domain.ctx.storage.sql);
  if (entity === undefined) return undefined;
  return initAccountContext(domain, entity);
}

/**
 * @route /
 */
async function routeAccountDomain(
  domain: AccountDomain,
  routing: Routing,
): Promise<Response> {
  const context = initAccountDomain(domain);
  if (isPathEnd(routing.path) && routing.request.method === "POST") {
    if (context !== undefined)
      throw new HttpError({
        status: 409,
        type: "exists",
        message: "Already exists",
      });
    return await postAccount(domain, routing);
  }
  if (context === undefined) throw NOT_FOUND();
  if (isPathEnd(routing.path)) {
    switch (routing.request.method) {
      case "GET":
        return await getAccount(context, routing);
      case "PATCH":
        return await patchAccount(context, routing);
      default:
        throw METHOD_NOT_ALLOWED();
    }
  }
  const [segment, path] = nextPathSegment(routing.path);
  switch (segment) {
    case "verify":
      if (!isPathEnd(path)) throw NOT_FOUND();
      if (routing.request.method !== "POST") throw METHOD_NOT_ALLOWED();
      return await CredentialDomain.postVerify(context, { ...routing, path });
    case "sessions":
      return await CredentialDomain.routeSessions(context, {
        ...routing,
        path,
      });
    case "tokens":
      return await CredentialDomain.routeTokens(context, { ...routing, path });
    case "rate":
      return await RateLimitDomain.route(context, { ...routing, path });
    default:
      throw NOT_FOUND();
  }
}

/**
 * Construct the account: the gateway, after the D1 claim gave it its id. The object's own name must
 * be the id's, so a body can't construct one account under another's name.
 * @route POST /
 */
async function postAccount(
  domain: AccountDomain,
  routing: Routing,
): Promise<Response> {
  const selfName = selfNameOf(domain);
  const claims = await AccountOps.claimsOfRequest(
    domain.env,
    routing.request,
    selfName,
  );
  AccountOps.requireService(claims, "gateway", "create");
  const def = AccountOps.parseDef(await AccountOps.readJson(routing.request));
  if (Account.objectName(def) !== selfName)
    throw new HttpError({
      status: 422,
      type: "wrong_object",
      message: "accountId isn't this object's",
    });
  // Re-check after the awaits: a concurrent construction may have won.
  if (initAccountDomain(domain) !== undefined)
    throw new HttpError({
      status: 409,
      type: "exists",
      message: "Already exists",
    });
  const now = Date.now();
  const entity: Account.Val = {
    ...def,
    bio: "",
    createdAt: now,
    revokedAt: null,
    retiredAt: null,
  };
  const context = initAccountContext(domain, entity);
  context.entity = AccountSql.insert(context.sql, entity);
  return AccountOps.jsonResponse(context.entity, 201);
}

/**
 * The account: everything to itself, its person owner and a site administrator; the public fields
 * to anyone else, anonymous included.
 * @route GET /
 */
async function getAccount(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  const entity = context.entity;
  const full =
    AccountOps.isSelf(entity, claims) ||
    AccountOps.isPersonOwner(entity, claims) ||
    AccountOps.isSiteAdmin(claims);
  return AccountOps.jsonResponse(full ? entity : AccountOps.publicView(entity));
}

/**
 * @route PATCH /
 */
async function patchAccount(
  context: Account.Context,
  routing: Routing,
): Promise<Response> {
  const claims = await AccountOps.claimsOfRequest(
    context.env,
    routing.request,
    context.selfName,
  );
  AccountOps.requirePrincipal(claims);
  if (!AccountOps.isSelf(context.entity, claims))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only the account itself",
    });
  const change = AccountOps.parseProfileChange(
    await AccountOps.readJson(routing.request),
  );
  return AccountOps.jsonResponse(
    AccountOps.setProfile({ context, claims }, change),
  );
}

export { initAccountContext as initContext, initAccountDomain as init };
