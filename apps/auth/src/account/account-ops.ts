// The account aspect's ops (design/account.md, "The contract"): construction, the profile, and the
// caller checks every aspect's routes share. A check reads who is asking from the opened claims,
// never from a field of the request; authority (an administrator, an owner) is read from rows: this
// Account's, or the caller's own Account's, asked by auth.
import {
  MAX_CLAIMS_CHAIN,
  type Principal,
  type Token as ClaimsToken,
} from "@githost/lib/claims";
import { reads } from "@githost/directory/d1";
import { setSiteAdmin } from "@githost/directory/accounts";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as AuditActs from "../audit/audit-acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as InboxClient from "@githost/repo/inbox";
import * as TenantClient from "@githost/repo/tenant";
import { signInRequired } from "../route-guard.ts";
import { signService } from "../sign.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as SignInD1 from "../signin/signin-d1.ts";
import type * as Account from "./account.ts";
import * as Agents from "../agents/agents.ts";
import * as Budget from "../budget/budget.ts";
import * as AccountClient from "./account-client.ts";
import * as AccountSql from "./account-sql.ts";
import * as ConnectorSql from "../connector/connector-sql.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import { MAX_BIO, MAX_NAME } from "./account.ts";
import {
  ACCEPTANCE_AGENTS,
  validAcceptanceLogin,
  validAccountLogin,
} from "./names.ts";

const FORBIDDEN_SELF = (): HttpError =>
  new HttpError({
    status: 403,
    type: "forbidden",
    message: "Only the account itself",
  });

const FORBIDDEN = (): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message: "Not allowed" });

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A request's JSON body, as unknown: 400 when it doesn't parse. */
async function readJson(request: Request | Response): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "bad_json",
      message: "The body isn't JSON",
    });
  }
}

/** A JSON response. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The principal a caller is, or acts on: a principal seal's claims, or a service claim's `on` seal.
 * Undefined for anyone else (anonymous, a raw credential, a runner, a service acting for an id).
 */
function principalOf(access: Account.ContextAccess): Principal | undefined {
  const { caller } = access;
  if (caller.kind !== "claims") return undefined;
  const { claims } = caller.opened;
  const named =
    claims.kind === "service" && claims.acting.kind === "on"
      ? claims.acting.claims
      : claims;
  // A runner or a job is a machine on a repository's behalf, never a principal here.
  if (
    named.kind === "user" ||
    named.kind === "agent" ||
    named.kind === "connector"
  )
    return named;
  return undefined;
}

/** Is the caller this account itself? A connector acts for its owner, as that person. */
function isSelf(access: Account.ContextAccess): boolean {
  return principalOf(access)?.id === access.context.entity.accountId;
}

/** Is the caller this agent's owner, a person? (An organization's owners are its Tenant's to say.) */
function isPersonOwner(access: Account.ContextAccess): boolean {
  const { entity } = access.context;
  const principal = principalOf(access);
  return (
    principal !== undefined &&
    principal.kind === "user" &&
    entity.type === "Bot" &&
    principal.id === entity.ownerId
  );
}

/**
 * Is the caller a person who owns the organization that owns this agent? Its Tenant says (1 call);
 * false at once for anything but an agent and a signed-in person other than its owner, so a check
 * that settles nearer never pays for it.
 */
async function isOrgOwner(access: Account.ContextAccess): Promise<boolean> {
  const { entity } = access.context;
  const principal = principalOf(access);
  if (
    entity.type !== "Bot" ||
    principal === undefined ||
    principal.kind !== "user" ||
    principal.id === entity.ownerId
  )
    return false;
  return (await orgStandingOf(access, entity.ownerId, principal.id)).owner;
}

/** `ask`, or what it already answered in this request where the read keeps answers (ContextAccess.asked). */
function askOnce<T>(
  access: Account.ContextAccess,
  question: string,
  ask: () => Promise<T>,
): Promise<T> {
  const { asked } = access;
  if (asked === undefined) return ask();
  const before = asked.get(question);
  // Each question has one asker, so one type.
  if (before !== undefined) return before as Promise<T>;
  const answer = ask();
  asked.set(question, answer);
  return answer;
}

/** What `id` is in the organization `orgId` now: its Tenant says (1 call). */
function orgStandingOf(
  access: Account.ContextAccess,
  orgId: number,
  id: number,
): Promise<OrgStanding> {
  return askOnce(access, `standing:${String(orgId)}:${String(id)}`, () =>
    askOrgStanding(access, orgId, id),
  );
}

interface OrgStanding {
  readonly owner: boolean;
  readonly member: boolean;
}

async function askOrgStanding(
  access: Account.ContextAccess,
  orgId: number,
  id: number,
): Promise<OrgStanding> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: id },
    rid: access.rid,
  });
  const which = await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: orgId },
    { ids: [id] },
  );
  return {
    owner: which.owners.includes(id),
    member: which.members.includes(id),
  };
}

/** Which of `ids` own organization `orgId`, and which are its members, in one call to its Tenant. */
async function orgStandingsOf(
  access: Account.ContextAccess,
  orgId: number,
  ids: readonly number[],
): Promise<{
  readonly owners: ReadonlySet<number>;
  readonly members: ReadonlySet<number>;
}> {
  if (ids.length === 0) return { owners: new Set(), members: new Set() };
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  const which = await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: orgId },
    { ids: [...ids] },
  );
  return { owners: new Set(which.owners), members: new Set(which.members) };
}

/**
 * Is the caller in this agent's chain (its creator, or one above), and still entitled to it? A
 * person in an organization's agent's chain counts only while they're a member of the
 * organization (its Tenant says, 1): someone removed keeps nothing over the agents they made
 * there, nor through a connector acting for them, which carries their id. The person owner of a
 * person's agent needs no call, nor does an agent in the chain, whose own revocation or
 * retirement ends what it may do.
 */
async function isChainMember(
  access: Account.ContextAccess,
  chain: readonly number[],
): Promise<boolean> {
  const { entity } = access.context;
  const principal = principalOf(access);
  if (
    entity.type !== "Bot" ||
    principal === undefined ||
    !chain.includes(principal.id)
  )
    return false;
  if (principal.kind === "agent" || principal.id === entity.ownerId)
    return true;
  return (await orgStandingOf(access, entity.ownerId, principal.id)).member;
}

/**
 * Is the caller a site administrator? A person only, read from their own Account's row (the seal
 * never says): itself when it's this one, else one call to theirs.
 */
async function isSiteAdmin(access: Account.ContextAccess): Promise<boolean> {
  const principal = principalOf(access);
  if (principal === undefined || principal.kind !== "user") return false;
  // An administrator's authority goes only with a full credential: a fine-grained token of theirs
  // is as narrow as it says, never an administrator's (rev-authority A1b).
  if (principal.token !== null) return false;
  return await isSiteAdminId(access, principal.id);
}

/** Whether account `id` is a site administrator: this one's row, else one call to theirs. */
async function isSiteAdminId(
  access: Account.ContextAccess,
  id: number,
): Promise<boolean> {
  const { context } = access;
  if (id === context.entity.accountId) return context.entity.siteAdmin;
  return askOnce(access, `site-admin:${String(id)}`, () =>
    askSiteAdmin(access, id),
  );
}

async function askSiteAdmin(
  access: Account.ContextAccess,
  id: number,
): Promise<boolean> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "site-admin",
    aud: ["auth"],
    acting: { for: id },
    rid: access.rid,
  });
  const answer = await AccountClient.getSiteAdmin(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: id },
  );
  return answer.siteAdmin;
}

/**
 * Is the caller a site administrator, for a read: as isSiteAdmin, or api's S(api, instance-export)
 * acting `for` an administrator's id: a purpose of its own, so no other S(api, admin) api mints for
 * an id (on any credential, a fine-grained token's included) ever opens these reads (rev-auth; A1b). That claim carries no seal of theirs: api sends it for the instance's
 * scheduled backup, which holds no credential (api's admin/instance-export.ts), and for its reads
 * alone. The id is held to the same test as a person's (their Account's row, 1), never taken on
 * api's word. Only GET /, /rate, /grant and /plan/usage ask this, the reads whose rows take that
 * claim; a write asks isSiteAdmin, which never counts it.
 */
async function isSiteAdminReading(
  access: Account.ContextAccess,
): Promise<boolean> {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "api" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.purpose !== "instance-export" ||
    caller.opened.claims.acting.kind !== "for"
  )
    return await isSiteAdmin(access);
  return await isSiteAdminId(access, caller.opened.claims.acting.id);
}

/** The caller is this account itself: 403 otherwise. */
function requireSelf(access: Account.ContextAccess): Principal {
  const principal = principalOf(access);
  if (principal === undefined || !isSelf(access)) throw FORBIDDEN_SELF();
  return principal;
}

/**
 * Not a session's principal (an agent's runner-held `a` token, which ends with its session): what
 * outlasts a session (a token made, rotated or revoked; the account's own profile) is never done
 * by one, or a session could mint a credential that outlives it. 403 otherwise. An agent's own
 * lasting token names its session on a person's machine too, for the record only: that token doesn't
 * end with the session, and keeps what it may do.
 */
function requireNotSession(access: Account.ContextAccess): void {
  const principal = principalOf(access);
  if (
    principal !== undefined &&
    principal.session !== null &&
    principal.credential.kind !== "token"
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A session's token makes no lasting change to the account or its tokens",
    });
}

/**
 * A full credential: a signed-in person, or a full-access token. A fine-grained token is narrower
 * than whatever it would make, so it never makes, rotates, lists or revokes a credential or an agent,
 * changes an account's profile, caps or grant, or reports usage, for its own account or (with a site
 * administrator's) anyone else's. No permission a token can hold grants it. 403 otherwise.
 */
function requireFullCredential(access: Account.ContextAccess): void {
  const principal = principalOf(access);
  if (principal !== undefined && principal.token !== null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A fine-grained token can't manage an account: use a full-access token or sign in",
    });
}

/**
 * No credential from a browser a token opened, whoever's: an agent's own browser (docs/api/runners.md)
 * is that agent and nothing more, so the one sitting at it gets no bearer token that outlives it or
 * that its token's revoke doesn't end. A person's is refused already (requireSignedIn); this holds
 * for an agent's, whose own token-making otherwise takes any credential of its own. 403.
 */
function refuseOpenedMaking(access: Account.ContextAccess): void {
  const credential = principalOf(access)?.credential;
  if (credential?.kind === "token" && credential.opened === true)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A browser a token signed in makes no token: make it with the token itself",
    });
}

/**
 * A session the person signed in to themselves: what a person's personal token is made from, so
 * revoking a leaked token ends every credential it could have made in their name. Never a token, a
 * session a token opened, or a connector. 403 otherwise.
 */
function requireSignedIn(access: Account.ContextAccess): void {
  const principal = principalOf(access);
  if (
    principal === undefined ||
    principal.kind !== "user" ||
    principal.credential.kind !== "signed-in"
  )
    throw signInRequired(
      "A personal token is made by its person, signed in: go to Settings → Tokens.",
    );
}

/**
 * What a person does to an agent's access, budget or goal, or to their computers, takes the person: a
 * web session a token opened is refused (403 sign-in-required), so a copied token's browser can't
 * give an agent more reach or money, or steer it. `what` says what it takes them for, as a sentence.
 * An agent acting within its own rights, and every other credential, goes on to the act's own checks.
 */
function refuseTokenOpened(access: Account.ContextAccess, what: string): void {
  const principal = principalOf(access);
  if (
    principal?.kind === "user" &&
    principal.credential.kind === "token" &&
    principal.credential.opened === true
  )
    throw signInRequired(what);
}

/**
 * Letting someone else start agents on a person's computer takes the person, signed in themselves
 * (requireSignedIn's rule): never a token, nor a session a token opened. An agent's own calls go on
 * to the act's own checks.
 */
function requireSignedInPerson(
  access: Account.ContextAccess,
  what: string,
): void {
  const principal = principalOf(access);
  if (principal?.kind === "user" && principal.credential.kind !== "signed-in")
    throw signInRequired(what);
}

/**
 * The caller's fine-grained token for managing `orgId`'s agents (its "agents: write"), or undefined
 * for a full credential, whose own checks follow. Any other fine-grained token is 403: no other
 * permission manages an agent. A person's only: an agent or a connector never uses it, whatever its
 * seal says. That the person still owns the organization is the caller's to check, live.
 */
function agentsTokenOf(
  access: Account.ContextAccess,
  orgId: number,
): ClaimsToken | undefined {
  const principal = principalOf(access);
  if (principal === undefined || principal.token === null) return undefined;
  if (principal.kind !== "user" || principal.token.agentsOrg === null)
    requireFullCredential(access);
  if (principal.token.agentsOrg !== orgId)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "This token manages another organization's agents",
    });
  return principal.token;
}

/**
 * Self, its person owner, an owner of the organization that owns it (1), or a site administrator
 * (1): 403 otherwise.
 */
async function requireSelfOwnerOrAdmin(
  access: Account.ContextAccess,
): Promise<void> {
  if (isSelf(access) || isPersonOwner(access)) return;
  if (await isOrgOwner(access)) return;
  if (await isSiteAdmin(access)) return;
  throw FORBIDDEN();
}

/** Whether the caller reads the whole profile: itself, its person owner or an administrator (1). */
async function readsWhole(access: Account.ContextAccess): Promise<boolean> {
  return (
    isSelf(access) ||
    isPersonOwner(access) ||
    (await isSiteAdminReading(access))
  );
}

/** The account as anyone may see it. */
function publicView(entity: Account.Val): Account.PublicView {
  return {
    accountId: entity.accountId,
    login: entity.login,
    type: entity.type,
    name: entity.name,
    bio: entity.bio,
    ownerId: entity.ownerId,
    createdAt: entity.createdAt,
    revokedAt: entity.revokedAt,
    retiredAt: entity.retiredAt,
    siteAdmin: entity.siteAdmin,
    placeholder: entity.placeholder,
  };
}

/**
 * A profile change: 422 on a field that isn't a string within its bound. Each is kept trimmed: a
 * space typed at either end isn't part of the name or the bio.
 */
function parseProfileChange(body: unknown): Account.ProfileChange {
  if (!isRecord(body)) throw invalid("Expected an object");
  const name =
    typeof body["name"] === "string" ? body["name"].trim() : body["name"];
  const bio =
    typeof body["bio"] === "string" ? body["bio"].trim() : body["bio"];
  if (
    name !== undefined &&
    (typeof name !== "string" || name.length > MAX_NAME)
  )
    throw invalid("name: a string of at most " + MAX_NAME);
  if (bio !== undefined && (typeof bio !== "string" || bio.length > MAX_BIO))
    throw invalid("bio: a string of at most " + MAX_BIO);
  return {
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof bio === "string" ? { bio } : {}),
  };
}

/** A construction body: 422 on anything malformed, by kind. */
/** An agent's grant as its construction gives it: in shape, within the caps, not yet expired. */
function parseAgentGrant(value: unknown): Agents.Grant {
  const grant = Agents.readGrant(value);
  if (typeof grant === "string") throw invalid(grant);
  if (grant.expiresAt !== null && grant.expiresAt <= Date.now())
    throw invalid("grant.expiresAt: in the future");
  return grant;
}

/** The budget an agent starts with: none, or an amount a fund would take. */
function parseStartingBudget(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= Budget.MAX_AMOUNT
  )
    return value;
  throw invalid("budget: micro-dollars, more than 0, or null");
}

/** Whose budget an agent's maker spends from; absent: a person made it. */
function parseBudgetId(value: unknown): number | undefined {
  if (value === undefined || isId(value)) return value;
  throw invalid("budgetId: the agent whose budget its maker spends from");
}

/** An agent's creator and chain: the creator first in a chain of distinct ids, within the seal's cap. */
function parseLineage(
  creatorId: unknown,
  chain: unknown,
): { creatorId: number; chain: number[] } {
  if (!isId(creatorId)) throw invalid("creatorId: who made the agent, by id");
  const list: readonly unknown[] = Array.isArray(chain) ? chain : [];
  const ids = list.filter(isId);
  if (
    !Array.isArray(chain) ||
    ids.length !== list.length ||
    ids.length === 0 ||
    ids.length > MAX_CLAIMS_CHAIN ||
    ids[0] !== creatorId ||
    new Set(ids).size !== ids.length
  )
    throw invalid(
      "chain: its creator first, up to the root, at most " +
        MAX_CLAIMS_CHAIN +
        " distinct ids",
    );
  return { creatorId, chain: ids };
}

function parseCreateBody(body: unknown): Account.CreateBody {
  if (!isRecord(body)) throw invalid("Expected an object");
  const { accountId, login, type, name, ownerId, firstOwner, grant, bio } =
    body;
  const { creatorId, chain } = body;
  if (!isId(accountId)) throw invalid("accountId: a positive integer");
  // The directory claimed the login first (its rules); this is the shape check a forged body meets.
  // The acceptance agents' holder takes its reserved login, which no one else may.
  if (
    typeof login !== "string" ||
    !(
      validAccountLogin(login) ||
      validAcceptanceLogin(login) ||
      login.toLowerCase() === ACCEPTANCE_AGENTS
    )
  )
    throw invalid("login");
  if (typeof name !== "string" || name.length > MAX_NAME)
    throw invalid("name: a string of at most " + MAX_NAME);
  if (bio !== undefined && (typeof bio !== "string" || bio.length > MAX_BIO))
    throw invalid("bio: a string of at most " + MAX_BIO);
  if (bio !== undefined && type === "Bot") throw invalid("bio: not an agent's");
  switch (type) {
    case "User":
      if (ownerId !== undefined || firstOwner !== undefined)
        throw invalid("a person has no owner");
      if (grant !== undefined || creatorId !== undefined || chain !== undefined)
        throw invalid("grant, creatorId, chain: agents only");
      return { accountId, login, type, name, bio };
    case "Organization":
      // No owner: the acceptance org (directory id 1), or a site administrator's (auth checked).
      if (!(isId(firstOwner) || firstOwner === null))
        throw invalid("firstOwner: the person creating the organization");
      if (ownerId !== undefined) throw invalid("ownerId: agents only");
      if (grant !== undefined || creatorId !== undefined || chain !== undefined)
        throw invalid("grant, creatorId, chain: agents only");
      return { accountId, login, type, name, bio, firstOwner };
    case "Bot":
      if (!isId(ownerId)) throw invalid("ownerId: an agent's owner, by id");
      if (firstOwner !== undefined)
        throw invalid("firstOwner: organizations only");
      return {
        accountId,
        login,
        type,
        name,
        ownerId,
        grant: grant === null ? null : parseAgentGrant(grant),
        chosen: parseChosen(body["chosen"]),
        ...parseLineage(creatorId, chain),
        budget: parseStartingBudget(body["budget"]),
        budgetId: parseBudgetId(body["budgetId"]),
        ...parsePlaceholder(body["placeholder"], grant, body["budget"]),
      };
    default:
      throw invalid("type: User, Organization or Bot");
  }
}

/** A person's choice an agent is constructed with (Agents.Chosen), or null. */
function parseChosen(value: unknown): Agents.Chosen | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw invalid("chosen: {by, at, grant}");
  const { by, at } = value;
  if (!isId(by) || !isId(at)) throw invalid("chosen: {by, at, grant}");
  return { by, at, grant: parseAgentGrant(value["grant"]) };
}

/**
 * A placeholder's construction: its identity's time (never ahead of now) and who made it. It holds
 * the empty grant and no budget, so even a body that skipped its owner's checks empowers nothing.
 */
function parsePlaceholder(
  value: unknown,
  grant: unknown,
  budget: unknown,
): { placeholder?: Account.Placeholder } {
  if (value === undefined) return {};
  if (!isRecord(value)) throw invalid("placeholder: {createdAt, by}");
  const { createdAt, by } = value;
  if (!isId(createdAt) || createdAt > Date.now())
    throw invalid("placeholder.createdAt: a time, in milliseconds, not ahead");
  if (!isId(by)) throw invalid("placeholder.by: who makes it, by id");
  if (
    grant === null ||
    !Agents.isEmptyGrant(parseAgentGrant(grant)) ||
    (budget !== undefined && budget !== null)
  )
    throw invalid("placeholder: the empty grant, and no budget");
  return { placeholder: { createdAt, by } };
}

/** Is `error` a 409 `constructed`: the resource exists already, as a retried create leaves it. */
function isConstructed(error: unknown): boolean {
  // Read by shape: repo's client may throw its own copy of HttpError until it moves to lib's.
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "status") === 409 &&
    Reflect.get(error, "type") === "constructed"
  );
}

/**
 * The account's resources in repo, made before its row (design/account.md, "Construction"): a
 * person's or an organization's Tenant (an agent's home is its owner's), then its Inbox. Each is
 * idempotent, so a create retried after a crash between them finishes the rest.
 */
async function constructExternal(
  context: Pick<Account.Context, "env">,
  body: Account.CreateBody,
  rid: string,
): Promise<void> {
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "construct",
    aud: ["repo"],
    acting: { for: body.accountId },
    rid,
  });
  if (body.type !== "Bot")
    try {
      await TenantClient.create(
        { TenantDomain: context.env.TenantDomain, token },
        {
          tenantId: body.accountId,
          kind: body.type,
          firstOwner: body.type === "Organization" ? body.firstOwner : null,
          // Nobody founded it: the built-in org (`acceptance`), or a site administrator's.
          ...(body.type === "Organization" && body.firstOwner === null
            ? { ownerless: true }
            : {}),
        },
      );
    } catch (error) {
      if (!isConstructed(error)) throw error;
    }
  try {
    await InboxClient.create(
      { InboxDomain: context.env.InboxDomain, token },
      { accountId: body.accountId },
    );
  } catch (error) {
    if (!isConstructed(error)) throw error;
  }
}

/** The account's row as its construction makes it. */
function newAccount(body: Account.CreateBody, now: number): Account.Val {
  const common = {
    accountId: body.accountId,
    login: body.login,
    name: body.name,
    siteAdmin: false,
    bio: body.type === "Bot" ? "" : (body.bio ?? ""),
    createdAt: now,
    revokedAt: null,
    retiredAt: null,
    placeholder: false,
  };
  // A placeholder shows its identity's time, and is retired from the moment it's made.
  if (body.type === "Bot" && body.placeholder !== undefined)
    return {
      ...common,
      createdAt: body.placeholder.createdAt,
      retiredAt: now,
      placeholder: true,
      type: "Bot",
      ownerId: body.ownerId,
    };
  return body.type === "Bot"
    ? { ...common, type: "Bot", ownerId: body.ownerId }
    : { ...common, type: body.type, ownerId: null };
}

/** Change the account's own profile. */
function setProfile(
  context: Account.Context,
  change: Account.ProfileChange,
): Account.Val {
  const before = context.entity;
  context.entity = AccountSql.update(context.sql, {
    accountId: before.accountId,
    ...(change.name === undefined ? {} : { name: change.name }),
    ...(change.bio === undefined ? {} : { bio: change.bio }),
  });
  // The name is what the Tenant shows; it hears a change in the same stretch.
  if (context.entity.name !== before.name)
    StreamOps.record(
      context,
      {
        type: "account/profile",
        accountId: before.accountId,
        name: context.entity.name,
      },
      Date.now(),
    );
  return context.entity;
}

/**
 * May the caller change this profile? The account itself, on a full credential and never a session's
 * token; or, for an
 * organization, one of its owners (its Tenant says, 1), whose description (bio) and name it is.
 */
async function requireProfileEditor(
  access: Account.ContextAccess,
): Promise<void> {
  requireNotSession(access);
  requireFullCredential(access);
  if (isSelf(access)) return;
  const { context } = access;
  const { entity } = context;
  const principal = principalOf(access);
  if (
    entity.type === "Organization" &&
    principal !== undefined &&
    principal.kind === "user"
  ) {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "members",
      aud: ["repo"],
      acting: { for: principal.id },
      rid: access.rid,
    });
    const which = await TenantClient.membersWhich(
      { TenantDomain: context.env.TenantDomain, token },
      { tenantId: entity.accountId },
      { ids: [principal.id] },
    );
    if (which.owners.includes(principal.id)) return;
  }
  // An organization's profile is its owners' to change, and the refusal says so (GitHub's: an owner).
  if (entity.type === "Organization")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an owner of the organization can change it",
    });
  throw FORBIDDEN_SELF();
}

/**
 * End this account: revoked or retired, with its personal tokens and web sessions, every connection
 * it gave an OAuth client and the tokens those issued, in one transaction. verify and the token
 * endpoint already refuse an ended account at read time; this makes the end durable, so nothing that
 * later reopens the account (a restore) brings a credential back with it. The tree's POST /revoke
 * and /retire come through here.
 */
function endAccount(
  context: Account.Context,
  end: { readonly revokedAt: number } | { readonly retiredAt: number },
  now: number,
  actor: Audit.Actor,
): Account.Val {
  return AuditActs.act(context, { actor, now }, () =>
    endAccountIn(context, end, now),
  );
}

/**
 * endAccount's writes, in the caller's transaction (one that also queues what the end owes), which
 * runs an audit act: the account's and its tokens' entries need one.
 */
function endAccountIn(
  context: Account.Context,
  end: { readonly revokedAt: number } | { readonly retiredAt: number },
  now: number,
): Account.Val {
  CredentialSql.revokeAll(context.sql, context.entity.accountId, now);
  ConnectorSql.revokeAll(context.sql, now);
  context.entity = recordEnd(
    context,
    AccountSql.update(context.sql, {
      accountId: context.entity.accountId,
      ...end,
    }),
  );
  return context.entity;
}

/**
 * The audit log's entry for an account revoked, retired or restored, under the act in force (which
 * the change fails without): when it ended, before and after. What becomes `context.entity`.
 */
function recordEnd(context: Account.Context, next: Account.Val): Account.Val {
  const was = context.entity;
  const ends = (v: Account.Val) => ({
    revokedAt: v.revokedAt,
    retiredAt: v.retiredAt,
  });
  // An agent's end is an "agent" entry on it, with the rest of its life; a person's is the account's.
  const id = was.accountId;
  const agent = was.type === "Bot";
  AuditSql.entry(context.sql, {
    what: agent ? "agent" : "account",
    who: { kind: "account", id },
    on: { kind: agent ? "agent" : "account", id },
    before: ends(was),
    after: ends(next),
  });
  return next;
}

/** PUT /site-admin's body. */
function parseSiteAdminBody(body: unknown): Account.SiteAdmin {
  const siteAdmin = isRecord(body) ? body["siteAdmin"] : undefined;
  if (typeof siteAdmin !== "boolean") throw invalid("siteAdmin: true or false");
  return { siteAdmin };
}

/** Is the caller auth's first-administrator claim, for this account? */
function isClaim(access: Account.ContextAccess): boolean {
  const { caller, context } = access;
  if (caller.kind !== "claims" || caller.opened.iss !== "auth") return false;
  const { claims } = caller.opened;
  return (
    claims.kind === "service" &&
    claims.purpose === "claim" &&
    claims.acting.kind === "for" &&
    claims.acting.id === context.entity.accountId
  );
}

/**
 * Make or unmake this person a site administrator: auth's first-administrator claim, or an
 * administrator on a session or a full token (never a fine-grained one), read from their own
 * Account (1 subrequest). The row first, then signin's list of administrators (1), then the
 * directory's display copy (1), which every Users list shows: a repeat brings both in line if it
 * stopped between them.
 */
async function putSiteAdmin(
  access: Account.ContextAccess,
  body: Account.SiteAdmin,
  now: number,
): Promise<Account.Val> {
  const { context } = access;
  if (!isClaim(access)) {
    const principal = principalOf(access);
    if (
      principal === undefined ||
      principal.kind !== "user" ||
      principal.token !== null ||
      !(await isSiteAdmin(access))
    )
      throw FORBIDDEN();
  }
  if (context.entity.type !== "User")
    throw invalid("Only a person can be a site administrator");
  // After the await: the row is read again by its update.
  context.entity = AccountSql.update(context.sql, {
    accountId: context.entity.accountId,
    siteAdmin: body.siteAdmin,
  });
  const { accountId } = context.entity;
  await SignInD1.write(SignInD1.writer(reads(context.env.signin)), [
    body.siteAdmin
      ? SignInD1.upsertAdminQuery(accountId, now)
      : SignInD1.deleteAdminQuery(accountId),
  ]);
  await setSiteAdmin(
    {
      reads: reads(context.env.directory),
      expected: DIRECTORY_MIGRATIONS.length,
    },
    accountId,
    body.siteAdmin,
  );
  return context.entity;
}

export {
  recordEnd,
  isChainMember,
  requireFullCredential,
  requireNotSession,
  constructExternal,
  endAccount,
  endAccountIn,
  isOrgOwner,
  askOnce,
  orgStandingOf,
  orgStandingsOf,
  isPersonOwner,
  isId,
  isRecord,
  isSelf,
  isSiteAdmin,
  isSiteAdminId,
  isSiteAdminReading,
  json,
  newAccount,
  parseCreateBody,
  parseProfileChange,
  principalOf,
  publicView,
  readJson,
  readsWhole,
  requireProfileEditor,
  requireSelf,
  refuseTokenOpened,
  requireSignedIn,
  refuseOpenedMaking,
  requireSignedInPerson,
  agentsTokenOf,
  requireSelfOwnerOrAdmin,
  setProfile,
  parseSiteAdminBody,
  putSiteAdmin,
};
