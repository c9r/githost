// The agents aspect's ops. First an agent's grant: an agent's grant at its own object, made with the agent
// at version 0, each change delivered whole to the agent's home Tenant on the Account stream before it
// answers (system-design.md, claims). Every change bumps the version, so a seal minted before it is
// refused at repo (401 grant-stale). Grants don't nest (#105): an agent's grant is bounded by what its
// owner allows, never by its maker's or its setter's, except where a person chose it (Agents.Chosen).
import {
  MAX_CLAIMS_CHAIN,
  MAX_GRANT_PATHS,
  checkGrantVersion,
  type Token as ClaimsToken,
} from "@githost/lib/claims";
import {
  choiceBeyond,
  excessOf,
  excessOfToken,
  liesIn,
  meetEffort,
  meetModels,
} from "@githost/lib/grant";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import { reads } from "@githost/directory/d1";
import { AGENT_IDS, accountByLogin, isAgentId } from "@githost/directory/read";
import { putAgent, markAgent, takeIdBlock } from "@githost/directory/accounts";
import * as TenantClient from "@githost/repo/tenant";
import * as AccountClient from "../account/account-client.ts";
import * as PlanOps from "../plan/plan-ops.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as Account from "../account/account.ts";
import {
  ACCEPTANCE_AGENTS,
  reservedAgentName,
  validAcceptanceLogin,
  validAgentName,
} from "../account/names.ts";
import * as BudgetClient from "../budget/budget-client.ts";
import * as BudgetOps from "../budget/budget-ops.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as StopOps from "../stop/stop-ops.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import type * as Credential from "../credential/credential.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import { signService } from "../sign.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as SessionSql from "../session/session-sql.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import * as TreeOps from "../tree/tree-ops.ts";
import * as TreeSql from "../tree/tree-sql.ts";
import * as AgentsClient from "./agents-client.ts";
import * as DeputyOps from "./deputy-ops.ts";
import * as CapsOps from "../caps/caps-ops.ts";
import * as AgentsSql from "./agents-sql.ts";
import * as Agents from "./agents.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const notAnAgent = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not an agent" });

/** A grant as a body gives it: its shape, its caps, and an expiry still ahead. */
function parseGrant(value: unknown, now: number): Agents.Grant {
  const grant = Agents.readGrant(value);
  if (typeof grant === "string") throw invalid(grant);
  if (grant.expiresAt !== null && grant.expiresAt <= now)
    throw invalid("grant.expiresAt: in the future");
  return grant;
}

/** PUT /grant's body. */
function parseGrantBody(body: unknown, now: number): Agents.GrantBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { grant, version } = body;
  return {
    grant: grant === null ? null : parseGrant(grant, now),
    version: version === null ? null : parseVersion(version),
    chosen: parseChosen(body["chosen"], now),
  };
}

/**
 * A restore's person's choice, as its backup kept it: `by` a person's id (an agent chooses none), `at`
 * no later than now, and a grant of the stored shape (its end may have passed since).
 */
function parseChosen(value: unknown, now: number): Agents.Chosen | null {
  if (value === undefined || value === null) return null;
  if (!AccountOps.isRecord(value)) throw invalid("chosen: {by, at, grant}");
  const { by, at } = value;
  if (
    typeof by !== "number" ||
    !Number.isSafeInteger(by) ||
    by <= 0 ||
    isAgentId(by)
  )
    throw invalid("chosen.by: the person who chose it, by id");
  if (
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    at <= 0 ||
    at > now
  )
    throw invalid("chosen.at: when, in milliseconds, not ahead");
  const grant = Agents.readGrant(value["grant"]);
  if (typeof grant === "string") throw invalid("chosen.grant: " + grant);
  return { by, at, grant };
}

/** A grant's version, as a body carries it. */
function parseVersion(version: unknown): number {
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 0
  )
    throw invalid("version: a grant's version");
  return version;
}

/** The two allow the same, whatever the order of their lists. */
function sameGrant(a: Agents.Grant | null, b: Agents.Grant | null): boolean {
  if (a === null || b === null) return a === b;
  return excessOf(a, b).length === 0 && excessOf(b, a).length === 0;
}

/** What two lists share, null in either being "every": each entry of one that lies in the other. */
function shared(
  field: "refs" | "paths",
  a: readonly string[] | null,
  b: readonly string[] | null,
): readonly string[] | null {
  if (a === null) return b;
  if (b === null) return a;
  return [
    ...new Set([
      ...a.filter((entry) => liesIn(field, entry, b)),
      ...b.filter((entry) => liesIn(field, entry, a)),
    ]),
  ];
}

/**
 * What `own` allows within `above` (its creator's): what a child keeps when its creator's grant
 * narrows. With no path left it's no access at all: a grant can't say "no path", and leaving
 * `paths` out would say every one. Nor can it hold more than MAX_GRANT_PATHS, which two lists can
 * share between them: that's no access too, until someone sets it.
 */
function withinGrant(
  own: Agents.Grant | null,
  above: Agents.Grant,
): Agents.Grant {
  if (own === null) return above;
  const scopes: Record<string, "read" | "write"> = {};
  for (const [name, level] of Object.entries(own.scopes)) {
    const most = above.scopes[name];
    if (most !== undefined) scopes[name] = most === "read" ? "read" : level;
  }
  const aboveRepos = above.repos;
  const paths = shared("paths", own.paths, above.paths);
  if (paths?.length === 0 || (paths?.length ?? 0) > MAX_GRANT_PATHS)
    return Agents.EMPTY_GRANT;
  return {
    scopes,
    repos:
      own.repos === "all"
        ? aboveRepos
        : aboveRepos === "all"
          ? own.repos
          : own.repos.filter((id) => aboveRepos.includes(id)),
    refs: shared("refs", own.refs, above.refs),
    paths,
    expiresAt:
      own.expiresAt === null || above.expiresAt === null
        ? (own.expiresAt ?? above.expiresAt)
        : Math.min(own.expiresAt, above.expiresAt),
    makesRepos: own.makesRepos && above.makesRepos,
    ...limitsWithin(own, above),
  };
}

/** What's left of the models and effort limits once `own` is narrowed by `above`; left out where neither has one. */
function limitsWithin(
  own: Agents.Grant,
  above: Agents.Grant,
): Pick<Agents.Grant, "models" | "effort"> {
  const models = meetModels(own.models, above.models);
  const effort = meetEffort(own.effort, above.effort);
  return {
    ...(models === null ? {} : { models }),
    ...(effort === null ? {} : { effort }),
  };
}

/**
 * An agent's grant as its construction makes it: version 0, and its account/grant fact recorded in
 * the same stretch as the row. The construction delivers it.
 */
function constructGrant(
  context: Account.Context,
  grant: Agents.Grant | null,
  chosen: Agents.Chosen | null,
  now: number,
): void {
  const { sql, entity } = context;
  AgentsSql.upsertGrant(sql, entity.accountId, { version: 0, grant });
  AgentsSql.setChosen(sql, entity.accountId, chosen);
  auditGrant(context, undefined, grant);
  StreamOps.record(
    context,
    {
      type: "account/grant",
      accountId: entity.accountId,
      version: 0,
      grant,
      stopped: null,
    },
    now,
  );
  if (!sameCaps(null, grant)) recordChoice(context, now);
}

/** Whether two grants let their agents start agents on the same models and effort. */
function sameCaps(a: Agents.Grant | null, b: Agents.Grant | null): boolean {
  const am = a?.models ?? null;
  const bm = b?.models ?? null;
  return (
    (a?.effort ?? null) === (b?.effort ?? null) &&
    (am === null || bm === null
      ? am === bm
      : am.length === bm.length && am.every((m) => bm.includes(m)))
  );
}

/**
 * This agent is in reach of the token managing its organization's agents: it has a grant, and that
 * fits inside the token's, whenever either ends. 403 otherwise: replacing a token hands over all the agent may do, and an
 * agent with no grant may do all its roles allow. Synchronous, and called in the stretch that makes
 * the change, so it judges the grant the change meets.
 */
function requireInReach(context: Account.Context, token: ClaimsToken): void {
  const view = AgentsSql.selectGrant(context.sql, context.entity.accountId);
  if (view === undefined) throw notAnAgent();
  if (view.grant === null)
    throw outOfReach("this agent has no grant, so it isn't limited at all");
  const excess = excessOfToken(token, view.grant);
  if (excess.length > 0)
    throw outOfReach(
      "this agent's grant is wider than the token (" + excess.join(", ") + ")",
    );
}

const outOfReach = (why: string): HttpError =>
  new HttpError({
    status: 403,
    type: "agent-out-of-reach",
    message: "This token can't manage the agent: " + why,
  });

/** Whether the caller is S(`iss`, `purpose`): a service claim from that issuer for that purpose. */
function isServiceClaim(
  access: Account.ContextAccess,
  iss: string,
  purpose: string,
): boolean {
  const { caller } = access;
  return (
    caller.kind === "claims" &&
    caller.opened.iss === iss &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === purpose
  );
}

/**
 * Who sees this agent's grant: itself, its person owner, an owner of its organization (its Tenant,
 * 1), its chain (the same, 1), a deputy of it (2) or a site administrator (their Account, 1). A person's fine-grained
 * token sees it only when it manages the organization's agents.
 */
async function requireGrantReader(
  access: Account.ContextAccess,
  ownerId: number,
): Promise<void> {
  // auth reading a setter's or deputy's grant and its choice (setGrantAsAgent, DeputyOps).
  if (AccountOps.isSelf(access) || isServiceClaim(access, "auth", "grant"))
    return;
  if (AccountOps.principalOf(access)?.kind === "user")
    AccountOps.agentsTokenOf(access, ownerId);
  if (AccountOps.isPersonOwner(access)) return;
  if (await AccountOps.isOrgOwner(access)) return;
  const { sql, entity } = access.context;
  const chain = AgentsSql.selectTree(sql, entity.accountId)?.chain ?? [];
  if (await AccountOps.isChainMember(access, chain)) return;
  // A deputy may set it, so it reads what it would replace (DeputyOps, 2).
  if ((await DeputyOps.deputyOf(access, Date.now())) !== undefined) return;
  // A person's credential, or S(api, instance-export) for one (isSiteAdminReading): GET /grant only reads.
  if (await AccountOps.isSiteAdminReading(access)) return;
  throw forbidden(
    "Only this agent, its owner, an account above it, an owner of its organization or an agent of its organization with agents: write (outside its chain, not under it, its person still an owner) reads its grant",
  );
}

/** GET /grant: the agent's grant and its version, and what it covers (coverOf). */
async function getGrant(
  access: Account.ContextAccess,
): Promise<Agents.GrantAnswer> {
  const { context } = access;
  const { entity } = context;
  if (entity.type !== "Bot") throw notAnAgent();
  await requireGrantReader(access, entity.ownerId);
  const view = AgentsSql.selectGrant(context.sql, entity.accountId);
  if (view === undefined) throw notAnAgent();
  return {
    ...view,
    covers: coverOf(context, view.grant),
    chosen: AgentsSql.selectChosen(context.sql, entity.accountId) ?? null,
  };
}

/**
 * Whether this agent is an organization's: its chain ends in the person who made it (or the one who
 * made the agent that did), and for an organization's agent that person isn't its owner.
 */
function isOrgAgent(context: Account.Context): boolean {
  const { entity, sql } = context;
  if (entity.type !== "Bot") return false;
  const chain = AgentsSql.selectTree(sql, entity.accountId)?.chain ?? [];
  return chain.at(-1) !== entity.ownerId;
}

/**
 * What `grant`, this agent's own, covers wherever one grant is judged within another (making or
 * steering an agent, narrowing what it made): the one meaning of no grant. For an organization's
 * agent no grant covers what Repo gives it, ORG_NO_GRANT, never everything. For a person's agent it
 * stays null: the person's role limits it, and every agent it makes, through the chain.
 */
function coverOf(
  context: Account.Context,
  grant: Agents.Grant | null,
): Agents.Grant | null {
  return grant === null && isOrgAgent(context) ? Agents.ORG_NO_GRANT : grant;
}

/** Another agent's grant as it stands, at its own Account (1). */
async function grantAt(
  access: Account.ContextAccess,
  accountId: number,
): Promise<Agents.GrantAnswer> {
  const { env, entity } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "grant",
    aud: ["auth"],
    acting: { for: entity.accountId },
    rid: access.rid,
  });
  return await AgentsClient.getGrant(
    { AccountDomain: env.AccountDomain, token },
    { accountId },
  );
}

/**
 * 403 unless an agent with this grant makes agents and starts them: its grant has `agents: "write"`
 * and hasn't ended, or it has no grant, so it may do all its owner may.
 */
function requireAgentsWrite(
  login: string,
  grant: Agents.Grant | null,
  now: number,
): void {
  if (grant === null) return;
  if (grant.expiresAt !== null && grant.expiresAt <= now)
    throw forbidden(
      login + "'s grant has ended, so it can't make agents or start them",
    );
  if (grant.scopes["agents"] !== "write")
    throw forbidden(
      login +
        "'s grant doesn't include agents: write, so it can't make agents or start them. Its owner can add it: PUT /api/v3/agents/" +
        login +
        "/grant",
    );
}

/**
 * 403 unless the agent `agentId` may start agents (requireAgentsWrite), by its grant as it stands at
 * its own Account (1). For whatever starts a session on an agent's say: a start by hand, or a file it
 * wrote. Grants are read there, never from a seal, which carries the version alone.
 */
async function requireStartsAgents(
  access: Account.ContextAccess,
  agent: { readonly id: number; readonly login: string },
  now: number,
): Promise<Agents.Grant | null> {
  const held = await grantAt(access, agent.id);
  requireAgentsWrite(agent.login, held.covers, now);
  return held.covers;
}

/**
 * Tell the agent's home the model and effort chosen for it as they stand, null where nobody chose, and
 * what its grant lets it start agents on (account/model): the listing row's copy. Call it in the
 * transaction of a change to either.
 */
function recordChoice(context: Account.Context, now: number): void {
  const { accountId } = context.entity;
  const { model, effort } = SessionSql.selectModelChoice(
    context.sql,
    accountId,
  );
  const grant = AgentsSql.selectGrant(context.sql, accountId)?.grant ?? null;
  StreamOps.record(
    context,
    {
      type: "account/model",
      accountId,
      model,
      effort,
      modelsAllowed: grant?.models ?? null,
      effortMax: grant?.effort ?? null,
    },
    now,
  );
  StreamOps.schedulePending(context, now);
}

/**
 * 403 unless a model and effort an agent gives one it starts lie within its grant's `models` and
 * `effort` (#236), naming what goes past and what's allowed. Null in `choice`, nothing named, passes
 * here: its start checks what it's filled in with. Its grant as it stands now, at every start; `limit`
 * null: no grant, so nothing limits it.
 */
function requireChoiceWithin(
  login: string,
  limit: {
    readonly models?: readonly string[] | null | undefined;
    readonly effort?: string | null | undefined;
  } | null,
  choice: { readonly model: string | null; readonly effort: string | null },
): void {
  if (limit === null) return;
  const beyond = choiceBeyond(limit, choice);
  if (beyond.length > 0)
    throw forbidden(
      login +
        "'s grant doesn't let it start agents on this: " +
        beyond.join("; "),
    );
}

/**
 * 403 unless what `next` adds to `held` lies within each person's choice that binds this write (#105):
 * the agent's own, and its writer's when an agent writes, since what an agent makes or widens is held
 * to the choice made for it. Narrowing is always free; so is keeping what's held. Only a person who
 * manages the agent's grant writes past a choice, and that write is a choice of its own. `held`
 * undefined: a new agent, which holds nothing yet.
 */
function requireWithinChosen(
  held: Agents.Grant | null | undefined,
  next: Agents.Grant | null,
  binding: readonly (Agents.Chosen | null | undefined)[],
): void {
  if (held !== undefined && isWithinGrant(held, next)) return;
  for (const chosen of binding) {
    if (chosen === null || chosen === undefined) continue;
    const kept =
      held === null || held === undefined ? [] : excessOf(chosen.grant, held);
    const beyond =
      next === null
        ? ["every repository"]
        : excessOf(chosen.grant, next).filter((e) => !kept.includes(e));
    if (beyond.length > 0)
      throw new HttpError({
        status: 403,
        type: "chosen",
        message:
          "A person chose this grant on " +
          new Date(chosen.at).toISOString() +
          ", and only a person who manages it widens it past that (" +
          beyond.join(", ") +
          ")",
        code: "agent_grant",
      });
  }
}

/** A person's choice of `grant` for an agent, or null for none: no grant chooses nothing to hold. */
function choiceOf(
  by: number,
  grant: Agents.Grant | null,
  now: number,
): Agents.Chosen | null {
  return grant === null ? null : { by, at: now, grant };
}

/** Whether two choices hold the agent to the same grant (who chose it, and when, aside). */
function sameChosen(
  a: Agents.Chosen | null | undefined,
  b: Agents.Chosen | null | undefined,
): boolean {
  return sameGrant(a?.grant ?? null, b?.grant ?? null);
}

const grantChanged = (message: string): HttpError =>
  new HttpError({ status: 409, type: "grant-changed", message });

/**
 * PUT /grant: an agent's owner sets its grant, wider or narrower. Its person owner, or an owner of
 * its organization (its Tenant says, 1), on a full credential or the token that manages the
 * organization's agents: then the grant it has and the one it's given both fit inside the token, so
 * neither is null. On any token, an end the agent has stays or comes sooner. Never the agent itself,
 * a session's token or a connector. It doesn't nest in its maker's (#105): the person's word is the
 * limit, and it's recorded as their choice, which holds against every agent's write after it and
 * reaches the agents below it (tree-ops narrow). `version` is the one the caller read, 409 once it's
 * changed, so nobody's change is lost under another's. The agent is recorded under the caller's token
 * (their Account, 1) before its grant changes: what a token leaves behind is there to find.
 *
 * The version goes up, the fact is recorded with the row, and the home Tenant is delivered it (1)
 * before this answers. When that call fails, the change stands and its delivery is queued. Until it
 * lands, the agent's seals carry a version newer than its home's, which repo refuses (503
 * grant-pending): the agent is paused, never left with the wider grant. The caller is told so (503).
 * The same grant again changes nothing. A revoked agent's may be set, so it can be narrowed before
 * it's restored; its home keeps the empty one until then (homeGrant).
 */
async function setGrant(
  access: Account.ContextAccess,
  body: Agents.GrantBody,
  now: number,
): Promise<Agents.GrantView> {
  const { context } = access;
  const { sql, entity } = context;
  if (entity.type !== "Bot") throw notAnAgent();
  if (isServiceClaim(access, "api", "admin"))
    return await setRestoredGrant(access, body.grant, body.chosen ?? null, now);
  // A person's choice is made by setting the grant, never written as such: a restore puts one back.
  if (body.chosen !== undefined && body.chosen !== null)
    throw invalid("chosen: only a restore puts back a person's choice");
  const principal = AccountOps.principalOf(access);
  if (principal?.kind === "agent")
    return await setGrantAsAgent(access, principal.id, body, now);
  AccountOps.requireNotSession(access);
  const within = AccountOps.agentsTokenOf(access, entity.ownerId);
  if (
    principal === undefined ||
    principal.kind !== "user" ||
    // The token manages an organization's agents, never its person's own.
    ((within !== undefined || !AccountOps.isPersonOwner(access)) &&
      !(await AccountOps.isOrgOwner(access)))
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an agent's owner sets its grant",
    });
  const { version } = body;
  if (version === null) throw invalid("version: the grant's version you read");
  if (within !== undefined) requireWithinToken(within, body.grant);
  const chosen = choiceOf(principal.id, body.grant, now);
  const judge = (): Agents.GrantView => {
    requireNotRetired(context);
    const held = AgentsSql.selectGrant(sql, entity.accountId);
    if (held === undefined) throw notAnAgent();
    if (held.version !== version)
      throw grantChanged(
        "This agent's grant changed since you read it (version " +
          String(held.version) +
          " now, not " +
          String(version) +
          "): read it again",
      );
    if (within !== undefined) requireInReach(context, within);
    if (principal.credential.kind === "token")
      requireEndKept(held.grant, body.grant);
    return held;
  };
  const read = judge();
  if (
    sameGrant(read.grant, body.grant) &&
    sameChosen(AgentsSql.selectChosen(sql, entity.accountId), chosen)
  )
    return read;
  const tokenId = tokenUsed(access);
  if (tokenId !== null)
    await recordTokenAgent(access, principal.id, tokenId, entity.accountId);
  // Judged again after that call, and nothing is awaited from here to the write.
  const current = judge();
  return await writeGrant(access, current.version, body.grant, now, chosen);
}

/**
 * PUT /grant from an agent: one above this agent in its chain, or a deputy of its owner
 * (DeputyOps.deputyOf): an agent with agents: write there. Grants don't nest (#105), so it widens or
 * narrows whatever its own grant holds, as far as the owner allows; what it adds lies within the
 * choice a person made for this agent, and within the one made for the caller, if any. Never itself,
 * nor one above it. On its full credential or a session's: a lead on a runner widens its workers. The
 * caller's choice is read at its Account (1), or with the deputy's standing (2). The change is the
 * grant's own: its version goes up and reaches the home Tenant.
 */
async function setGrantAsAgent(
  access: Account.ContextAccess,
  callerId: number,
  body: Agents.GrantBody,
  now: number,
): Promise<Agents.GrantView> {
  const { context } = access;
  const { sql, entity } = context;
  AccountOps.requireFullCredential(access);
  const { version } = body;
  if (version === null) throw invalid("version: the grant's version you read");
  const chain = AgentsSql.selectTree(sql, entity.accountId)?.chain ?? [];
  const setter = await setterChoice(access, chain, callerId, now);
  const judge = (): Agents.GrantView => {
    requireNotRetired(context);
    const held = AgentsSql.selectGrant(sql, entity.accountId);
    if (held === undefined) throw notAnAgent();
    if (held.version !== version)
      throw grantChanged(
        "This agent's grant changed since you read it (version " +
          String(held.version) +
          " now, not " +
          String(version) +
          "): read it again",
      );
    // An end stays or comes sooner: a person put it off or lifts it, signed in, never an agent.
    requireEndKept(held.grant, body.grant);
    requireWithinChosen(coverOf(context, held.grant), body.grant, [
      AgentsSql.selectChosen(sql, entity.accountId),
      setter,
    ]);
    return held;
  };
  const read = judge();
  if (sameGrant(read.grant, body.grant)) return read;
  return await writeGrant(access, read.version, body.grant, now, undefined);
}

/**
 * The choice a person made for an agent setting this one's grant (null: none), or 403 when it may
 * set none: one above it in its chain (its own Account, 1), or a deputy of its owner (2).
 */
async function setterChoice(
  access: Account.ContextAccess,
  chain: readonly number[],
  callerId: number,
  now: number,
): Promise<Agents.Chosen | null> {
  if (callerId !== access.context.entity.accountId && chain.includes(callerId))
    return (await grantAt(access, callerId)).chosen;
  const deputy = await DeputyOps.deputyOf(access, now);
  if (deputy === undefined)
    throw forbidden(
      "Only an agent's owner, an agent above it or another agent of its owner with agents: write sets its grant",
    );
  return deputy.chosen;
}

/** Whether `grant` lies wholly within `bound` (null: unrestricted, in either). */
function isWithinGrant(
  bound: Agents.Grant | null,
  grant: Agents.Grant | null,
): boolean {
  if (bound === null) return true;
  if (grant === null) return false;
  return excessOf(bound, grant).length === 0;
}

/** An end set on an agent is put off or lifted by a person signed in, never on a token: 403. */
function requireEndKept(
  held: Agents.Grant | null,
  next: Agents.Grant | null,
): void {
  const end = held?.expiresAt ?? null;
  if (end === null) return;
  const asked = next?.expiresAt ?? null;
  if (asked === null || asked > end)
    throw new HttpError({
      status: 403,
      type: "end-kept",
      message:
        "This agent ends on " +
        new Date(end).toISOString() +
        ", and a token can't put that off: its owner does, signed in",
    });
}

/** A grant a token gives fits inside it, whenever either ends: 422 otherwise, naming the excess. */
function requireWithinToken(
  token: ClaimsToken,
  grant: Agents.Grant | null,
): void {
  if (grant === null)
    throw invalid(
      "grant: required, since a token gives an agent no more than it allows itself",
    );
  const excess = excessOfToken(token, grant);
  if (excess.length > 0)
    throw invalid("grant: wider than the token (" + excess.join(", ") + ")");
}

/**
 * PUT /grant from S(api, admin) (a site administrator, whom api asked auth about): a restored
 * agent's grant, set once (main's PUT /api/admin/accounts/:name/grant). Only while it has the
 * restore's empty grant (409 once set: after that it's its owner's). Grants don't nest (#105), so
 * its creator's doesn't bound it. With `chosen`, the choice a person made of it is put back as the
 * backup kept it, that person's still, and reaches the agents below it as any choice does.
 */
async function setRestoredGrant(
  access: Account.ContextAccess,
  grant: Agents.Grant | null,
  chosen: Agents.Chosen | null,
  now: number,
): Promise<Agents.GrantView> {
  const { context } = access;
  if (grant === null) throw invalid("grant: required");
  // A retired agent stays retired: its grant is never set again, even the restore's empty one.
  if (context.entity.retiredAt !== null)
    throw new HttpError({
      status: 409,
      type: "retired",
      message: "This agent is retired for good: make a new one",
    });
  const current = AgentsSql.selectGrant(context.sql, context.entity.accountId);
  if (current === undefined) throw notAnAgent();
  if (!Agents.isEmptyGrant(current.grant))
    throw new HttpError({
      status: 409,
      type: "grant-set",
      message: "This agent's grant is set; its owner changes it",
    });
  // The person's choice as the backup kept it, `by` that person still: none sets a new one here.
  return await writeGrant(
    access,
    current.version,
    grant,
    now,
    chosen ?? undefined,
  );
}

/** 409 for an agent retired for good, saying so plainly of a placeholder (it was never one that acted). */
function requireNotRetired(context: Account.Context): void {
  const { entity } = context;
  if (entity.placeholder)
    throw new HttpError({
      status: 409,
      type: "retired",
      message:
        entity.login +
        " is a placeholder for an imported identity: it never acts here",
    });
  if (entity.retiredAt !== null)
    throw new HttpError({
      status: 409,
      type: "retired",
      message: "This agent is retired for good: make a new one",
    });
}

/**
 * A grant written at the next version, its fact recorded and delivered to the home Tenant. `chosen`
 * is a person's choice (#105) recorded with it, or null to clear one; undefined keeps what's there.
 * A choice reaches the agents it made, which keep only what lies within it and hold it as theirs:
 * told from its queue, a page a step (tree-ops narrowPage). No other change reaches them.
 */
async function writeGrant(
  access: Account.ContextAccess,
  version: number,
  grant: Agents.Grant | null,
  now: number,
  chosen: Agents.Chosen | null | undefined,
): Promise<Agents.GrantView> {
  const { context } = access;
  const { sql, entity } = context;
  const view = AuditActs.byCaller(access, now, () => {
    const was = AgentsSql.selectGrant(sql, entity.accountId)?.grant ?? null;
    const view = AgentsSql.upsertGrant(sql, entity.accountId, {
      version: version + 1,
      grant,
    });
    auditGrant(context, was, view.grant);
    StreamOps.record(
      context,
      {
        type: "account/grant",
        accountId: entity.accountId,
        version: view.version,
        grant: homeGrant(context, view.grant),
        stopped: StopOps.homeFactOf(context),
      },
      now,
    );
    // The listing's copy of what it may start agents on.
    if (!sameCaps(was, view.grant)) recordChoice(context, now);
    if (chosen !== undefined)
      AgentsSql.setChosen(sql, entity.accountId, chosen);
    if (chosen !== undefined && chosen !== null)
      TreeOps.queueNarrow(context, 0, now);
    return view;
  });
  await deliverGrantChange(access, "The grant is saved");
  return view;
}

/**
 * A grant given or changed, in the agent's audit log under the act in force: the whole grant before
 * and after (null: unrestricted). Nothing when it's the same.
 */
function auditGrant(
  context: Account.Context,
  before: Agents.Grant | null | undefined,
  after: Agents.Grant | null,
): void {
  if (before !== undefined && JSON.stringify(before) === JSON.stringify(after))
    return;
  const agent = context.entity.accountId;
  AuditSql.entry(context.sql, {
    what: "grant",
    who: { kind: "account", id: agent },
    on: { kind: "agent", id: agent },
    before: before === undefined ? null : { grant: before },
    after: { grant: after },
  });
}

/**
 * Deliver a grant change to the agent's home before the request answers. When the home doesn't
 * take it, the change stands and its delivery is queued; the agent is paused meanwhile (repo answers
 * its seals grant-pending), and the caller is told so (503), `saved` saying what stands.
 */
async function deliverGrantChange(
  access: Account.ContextAccess,
  saved: string,
): Promise<void> {
  if ((await StreamOps.deliverNow(access.context, access.rid)) === "failed")
    throw new HttpError({
      status: 503,
      type: "grant-undelivered",
      message:
        saved +
        ". The agent is paused until this change reaches its home; we're retrying",
    });
}

/** A grant that allows nothing: no permission, no repository. */
const NO_GRANT: Agents.Grant = {
  scopes: {},
  repos: [],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};

/**
 * The grant the agent's home is told: nothing while it's revoked or retired, so whatever the home
 * judges without a seal (canStill: an auto-merge's enabler, its merge queue) refuses it too, as main
 * turned a retired agent's auto-merges off. Its own grant is kept, and a restore tells it again.
 * Retired with a session still stopping, it's told its own grant and that it's stopped (TreeOps.retire
 * stops it): all that allows is saving its work to ended/, which its runner does last.
 */
function homeGrant(
  context: Account.Context,
  grant: Agents.Grant | null,
): Agents.Grant | null {
  const { entity, sql } = context;
  if (entity.revokedAt !== null) return NO_GRANT;
  if (entity.retiredAt === null) return grant;
  return StopOps.markOf(context) !== undefined &&
    SessionSql.selectOpen(sql, entity.accountId) !== undefined
    ? grant
    : NO_GRANT;
}

/**
 * An agent's token ended (revoked or rotated), or it was stopped or started again: the grant is
 * unchanged but its version goes up, so a seal minted before is refused at repo (grant-stale). Its
 * home is told its stop with it, for what acts for the agent without a seal. Recorded in the caller's
 * synchronous stretch, with the change it follows; nothing for a person or an organization. True
 * when a version went up, so the route delivers it (deliverGrantChange).
 */
function bumpGrantVersion(context: Account.Context, now: number): boolean {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return false;
  const current = AgentsSql.selectGrant(sql, entity.accountId);
  if (current === undefined) return false;
  const view = AgentsSql.upsertGrant(sql, entity.accountId, {
    version: current.version + 1,
    grant: current.grant,
  });
  StreamOps.record(
    context,
    {
      type: "account/grant",
      accountId: entity.accountId,
      version: view.version,
      grant: homeGrant(context, view.grant),
      stopped: StopOps.homeFactOf(context),
    },
    now,
  );
  return true;
}

/**
 * Tell the agent's home the stop that stands on it again, with why, which a home that heard it before
 * the owner's listing kept none of: its grant as it is, at the version it has, which the home applies
 * as the same one. Nothing where no stop stands. In the caller's transaction; delivered on the queue.
 */
function retellStop(context: Account.Context, now: number): void {
  const { sql, entity } = context;
  const stopped = StopOps.homeFactOf(context);
  const current = AgentsSql.selectGrant(sql, entity.accountId);
  if (stopped === null || current === undefined) return;
  StreamOps.record(
    context,
    {
      type: "account/grant",
      accountId: entity.accountId,
      version: current.version,
      grant: homeGrant(context, current.grant),
      stopped,
    },
    now,
  );
  StreamOps.schedulePending(context, now);
}

/**
 * The agent's grant version for its seal, refusing one whose grant has expired (401 grant-expired);
 * null for a person or an organization.
 */
function sealGrantVersion(
  context: Account.Context,
  now: number,
): number | null {
  const { sql, entity } = context;
  if (entity.type !== "Bot") return null;
  const view = AgentsSql.selectGrant(sql, entity.accountId);
  if (view === undefined)
    throw new HttpError({
      status: 500,
      message: "An agent without a grant row",
    });
  const expiresAt = view.grant?.expiresAt ?? null;
  if (expiresAt !== null && expiresAt <= now)
    throw new HttpError({
      status: 401,
      type: "grant-expired",
      message: "This agent's grant has expired",
    });
  return view.version;
}

/**
 * An agent's own seal at its own Account carries the grant version auth sealed. One older than
 * the agent's version now (its grant narrowed, its token revoked, it stopped since) is 401
 * `grant-stale`, as at its home Tenant: a front's cached seal ends at the change here too, and
 * fetches a fresh one once (rev-authority A4). Read from this object's own row: no call.
 * Its seal acting at another Account (a parent at its child's) isn't compared: a grant narrows
 * repository reach, not control over the agent's own children, a revoke cascades to them, and
 * what's left is the front's seal cache, its documented minute; asking would cost a call each.
 */
function requireFreshSeal(access: Account.ContextAccess): void {
  const { caller, context } = access;
  const { entity } = context;
  if (caller.kind !== "claims" || entity.type !== "Bot") return;
  const principal = AccountOps.principalOf(access);
  if (
    principal === undefined ||
    principal.kind !== "agent" ||
    principal.id !== entity.accountId
  )
    return;
  const view = AgentsSql.selectGrant(context.sql, entity.accountId);
  if (view === undefined) return;
  checkGrantVersion(caller.opened.claims, view.version);
}

/** Of these people, those who are members of the organization now (its Tenant, 1; none asked, none). */
async function membersAmong(
  access: Account.ContextAccess,
  orgId: number,
  ids: readonly number[],
): Promise<readonly number[]> {
  if (ids.length === 0) return [];
  const { env } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: orgId },
    rid: access.rid,
  });
  const which = await TenantClient.membersWhich(
    { TenantDomain: env.TenantDomain, token },
    { tenantId: orgId },
    { ids },
  );
  return which.members;
}

/**
 * Whether an agent of `ownerId` is stopped (Agents.Stopped): someone stopped it, or its creator
 * left. 1 for an organization's that nobody stopped, else 0.
 */
async function stoppedOf(
  access: Account.ContextAccess,
  ownerId: number,
  chain: readonly number[],
): Promise<Agents.Stopped | null> {
  const mark = StopOps.saidOf(access.context);
  if (mark !== null) return { reason: "stopped", ...mark };
  const head = chain.at(-1);
  // A person's agent is headed by its owner; an organization's, by the person who made the first.
  if (head === undefined || head === ownerId) return null;
  const members = await membersAmong(access, ownerId, [head]);
  return members.includes(head)
    ? null
    : { reason: "creator_left", orgId: ownerId };
}

/**
 * GET /tree: the agent's place in its tree, by id, and whether it's stopped (stoppedOf, 1). Its grant
 * and narrowings go only to the near: itself, an account in its chain (an organization's Tenant, 1),
 * its person owner, or a site administrator (the caller's own Account, 1), each asked only when
 * nothing nearer settles it.
 */
async function getTree(access: Account.ContextAccess): Promise<Agents.Tree> {
  const { context } = access;
  const { entity } = context;
  if (entity.type !== "Bot") throw notAnAgent();
  const tree = AgentsSql.selectTree(context.sql, entity.accountId);
  if (tree === undefined) throw notAnAgent();
  const far: Agents.Tree = {
    accountId: entity.accountId,
    creatorId: tree.creatorId,
    chain: tree.chain,
    ownerId: entity.ownerId,
    retired:
      entity.retiredAt === null
        ? null
        : {
            at: entity.retiredAt,
            by: TreeSql.selectRetiredBy(context.sql),
            returned: BudgetOps.returnedOf(context),
          },
    // A revocation running through its children; retirement's and stops come with their sagas.
    cascade: cascadeOf(context.sql, entity.retiredAt),
    stopped: await stoppedOf(access, entity.ownerId, tree.chain),
  };
  const near =
    AccountOps.isSelf(access) ||
    AccountOps.isPersonOwner(access) ||
    (await AccountOps.isChainMember(access, tree.chain)) ||
    (await AccountOps.isSiteAdmin(access));
  if (!near) return far;
  // After the await: read the grant as it stands now.
  const grant = AgentsSql.selectGrant(context.sql, entity.accountId);
  if (grant === undefined) throw notAnAgent();
  // Narrowings are recorded by repo's walk; their feed comes with it.
  return { ...far, grant, narrowed: [], narrowedMore: false };
}

// ---- At an owner's object (design/account.md, "Agents"): making an owned agent and listing them.
// The name is held here, among the owner's live agents, before anything else; the id comes from the
// owner's block (a new one from the directory once per BLOCK_SIZE agents); the agent is then
// constructed at its own object, with its grant, and given its first token.
//
// A construction that stops partway leaves its row held (made 0): a retry with the same name and
// creator picks the same id up and finishes it, since the agent's POST / and its first token are
// each safe to repeat (409 constructed is taken as done; a second first token is only a token).
//
// Interleaving: the awaits are the directory's block, the agent's construction and its token. The
// name is checked and held in one synchronous stretch, and re-checked after the block's await.

const forbidden = (message = "Forbidden"): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** Most agents one page lists, and the page when none is asked. */
const MAX_PAGE = 100;
const DEFAULT_PAGE = 30;

/** The first token an agent is made with: full, named for what it is. */
const FIRST_TOKEN: Omit<Credential.TokenCreateBody, "expires"> = {
  name: "first",
  full: true,
  permissions: {},
  repositories: "all",
  refs: null,
  paths: null,
  agentsOrg: null,
};

/** POST /agents' body. */
function parseAgentCreateBody(body: unknown, now: number): Agents.CreateBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { name, displayName, budget, grant } = body;
  if (typeof name === "string" && reservedAgentName(name))
    throw invalid(`invalid login: "${name}" is reserved`);
  if (typeof name !== "string" || !validAgentName(name))
    throw invalid(
      "name: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit",
    );
  if (
    displayName !== null &&
    (typeof displayName !== "string" || displayName.length > Account.MAX_NAME)
  )
    throw invalid("displayName: null or at most " + Account.MAX_NAME);
  if (budget !== null && !BudgetOps.isAmount(budget))
    throw invalid("budget: null or " + BudgetOps.AMOUNT);
  return {
    name,
    displayName,
    budget,
    grant: grant === null ? null : parseGrant(grant, now),
  };
}

/**
 * Who makes an agent of this owner, as its creator. A person makes their own; an organization's are
 * made by its owners (its Tenant says, 1), each the creator of what they make, on a full credential
 * or their token that manages its agents: then the agent needs a grant that fits inside the token.
 * An agent makes one for its own owner, whoever that is, on its full token or a session's: a lead on
 * a runner starts its workers. What it may hand down is its own Account's to say (startMaking).
 */
async function requireCreator(
  access: Account.ContextAccess,
  grant: Agents.Grant | null,
): Promise<number> {
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (principal?.kind === "agent") {
    AccountOps.requireFullCredential(access);
    if (entity.type === "Bot" || principal.owner !== entity.accountId)
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message: "An agent makes agents for its own owner only",
      });
    return principal.id;
  }
  const within = AccountOps.agentsTokenOf(access, entity.accountId);
  if (within !== undefined) {
    // An organization's agents only: a person's own take their full credential.
    if (entity.type !== "Organization") throw forbidden();
    requireWithinToken(within, grant);
  }
  if (entity.type === "User") {
    if (!AccountOps.isSelf(access)) throw forbidden();
    return entity.accountId;
  }
  if (
    entity.type !== "Organization" ||
    principal === undefined ||
    principal.kind !== "user"
  )
    throw forbidden();
  AccountOps.requireNotSession(access);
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
  if (!which.owners.includes(principal.id))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an organization's owners make its agents",
    });
  return principal.id;
}

/**
 * The personal token the caller's credential is or came from, which what it makes is recorded
 * under; null for a session the person signed in to.
 */
function tokenUsed(access: Account.ContextAccess): string | null {
  const credential = AccountOps.principalOf(access)?.credential;
  return credential?.kind === "token" ? credential.id : null;
}

function keyOf(owner: Account.Val, agent: AgentsSql.Owned): Agents.Key {
  return {
    accountId: agent.accountId,
    ownerId: owner.accountId,
    name: agent.name,
    login: owner.login + "/" + agent.name,
    revoked: agent.revokedAt !== null,
  };
}

/** The next id for an agent of this owner: from its block, taking a new block when it's spent. */
async function nextId(context: Account.Context): Promise<number> {
  const id = AgentsSql.takeId(context.sql);
  if (id !== undefined) return id;
  const block = await takeIdBlock(
    {
      reads: reads(context.env.directory),
      expected: DIRECTORY_MIGRATIONS.length,
    },
    context.entity.accountId,
  );
  if (block === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "This owner isn't a live account",
    });
  // After the await: another creation may have set a block meanwhile; this one is newer either way.
  AgentsSql.setBlock(context.sql, block.first, block.last);
  const taken = AgentsSql.takeId(context.sql);
  if (taken === undefined) throw new Error("a fresh id block had no ids");
  return taken;
}

/** POST /agents: make an owned agent, with its grant and its first token. */
async function createAgent(
  access: Account.ContextAccess,
  body: Agents.CreateBody,
  now: number,
): Promise<Agents.Created> {
  const creatorId = await requireCreator(access, body.grant);
  const maker = creatorId >= AGENT_IDS;
  return withToken(
    await makeOwned(
      access,
      body,
      // An agent's own token isn't one that manages agents: only a person's is recorded.
      {
        creatorId,
        chain: [creatorId],
        tokenId: maker ? null : tokenUsed(access),
        tokenEnd: CredentialOps.endGivenBy(access),
      },
      now,
      true,
      maker ? "agent" : "person",
    ),
  );
}

/** The built-in org that owns the acceptance interface's repositories (directory id 1). */
const ACCEPTANCE_ORG_ID = 1;

/** Is the caller auth's acceptance service, at the account that holds the acceptance agents? */
function isAcceptance(access: Account.ContextAccess): boolean {
  const { caller, context } = access;
  return (
    context.entity.type === "User" &&
    context.entity.login.toLowerCase() === ACCEPTANCE_AGENTS &&
    caller.kind === "claims" &&
    caller.opened.iss === "auth" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "acceptance"
  );
}

/** POST /acceptance/agents' body: a name by the acceptance interface's rule. */
function parseAcceptanceAgentBody(body: unknown): Agents.CreateBody {
  const name = AccountOps.isRecord(body) ? body["name"] : undefined;
  if (typeof name !== "string" || !validAcceptanceLogin(name))
    throw invalid(
      "name: letters, digits, '.', '_' and '-', at most 100, not starting with '.' or '-'",
    );
  return { name, displayName: null, budget: null, grant: null };
}

/**
 * POST /acceptance/agents, at the holder (`acceptance-agents`): an agent of the acceptance
 * interface, unrestricted by any grant (repo's roles decide, and the holder owns no repository, so
 * only the battery's grants give it any), with its first token. The holder is its creator and the
 * root of its chain.
 */
async function createAcceptanceAgent(
  access: Account.ContextAccess,
  body: Agents.CreateBody,
  now: number,
): Promise<Agents.Created> {
  if (!isAcceptance(access)) throw forbidden();
  const holder = access.context.entity.accountId;
  return withToken(
    await makeOwned(
      access,
      body,
      { creatorId: holder, chain: [holder], tokenId: null, tokenEnd: null },
      now,
      true,
    ),
  );
}

/** Make an owned agent of this owner, made by `creatorId`, with its grant and its first token. */
/**
 * An organization's teams and agents share one set of names (`@acme/x` is one or the other), so an
 * agent doesn't take a team's slug (its Tenant says, 1), as main: else the agent's approval would
 * satisfy the team's code-owner review.
 */
async function requireNoTeam(
  access: Account.ContextAccess,
  name: string,
): Promise<void> {
  const { context } = access;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "teams",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
  const { teams } = await TenantClient.teamsWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: context.entity.accountId },
    { slugs: [name.toLowerCase()] },
  );
  if (teams.length > 0)
    throw new HttpError({
      status: 422,
      type: "already_exists",
      message:
        context.entity.login +
        "/" +
        name +
        " is a team: teams and agents share an organization's names",
    });
}

/** Who made an agent, and its chain: the creator first, up to the root. */
interface Lineage {
  readonly creatorId: number;
  readonly chain: readonly number[];
}

/** Who asks for an agent: its creator, an agent or a person; or auth, for a restore or the acceptance interface. */
type MadeBy = "agent" | "person" | "auth";
/** Who makes an agent now: its lineage, and the token that does, recorded with it. */
interface Maker extends Lineage {
  /** The creator's personal token making it; null: none did. */
  readonly tokenId: string | null;
  /** When the agent's first token ends: with the one it's made on (endGivenBy); null: never. */
  readonly tokenEnd: number | null;
}

/** An owned agent made, with its first token when one was asked for. */
interface Made {
  readonly agent: Agents.Key;
  readonly chain: readonly number[];
  readonly token: Credential.TokenCreated | null;
}

/** A made agent with its first token, as POST /agents answers it. */
function withToken(made: Made): Agents.Created {
  if (made.token === null) throw new Error("an agent made without its token");
  return { agent: made.agent, chain: made.chain, token: made.token };
}

/**
 * A half-made agent has the grant this retry asks for (its own GET /grant, 1), 422 when it doesn't:
 * finishing it would answer an agent that may do other than was asked.
 */
async function requireMadeWith(
  access: Account.ContextAccess,
  agentRef: Account.Ref,
  login: string,
  body: Pick<Agents.CreateBody, "grant" | "budget">,
  by: MadeBy,
): Promise<void> {
  const { context, rid } = access;
  const view = await AgentsClient.getGrant(
    {
      AccountDomain: context.env.AccountDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "grant",
        aud: ["auth"],
        acting: { for: context.entity.accountId },
        rid,
      }),
    },
    agentRef,
  );
  if (!sameGrant(view.grant, body.grant))
    throw invalid(
      "grant: an earlier attempt at " +
        login +
        " stopped partway with a different grant: ask for the one it had, or use another name",
    );
  // A restore gives none.
  if (by === "auth") return;
  const { state } = await BudgetClient.getBudget(
    {
      AccountDomain: context.env.AccountDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "budget",
        aud: ["auth"],
        acting: { for: context.entity.accountId },
        rid,
      }),
    },
    agentRef,
    { before: null, limit: 0 },
  );
  if (state.budget !== body.budget)
    throw invalid(
      "budget: an earlier attempt at " +
        login +
        " stopped partway with a different budget: ask for the one it had, or use another name",
    );
}

/** auth's claim acting for the agent making another, for its tree. */
async function makerAccess(access: Account.ContextAccess, makerId: number) {
  const { env } = access.context;
  return {
    AccountDomain: env.AccountDomain,
    token: await signService({
      keys: env.SERVICE_KEYS,
      purpose: "tree",
      aud: ["auth"],
      acting: { for: makerId },
      rid: access.rid,
    }),
  };
}

/**
 * An agent's own Account checks, allots and records the child it's making (1). Refused, the name
 * taken for it just now is free again, so nothing is left of a creation that never began.
 */
async function startMaking(
  access: Account.ContextAccess,
  makerId: number,
  body: Agents.MakingBody,
  inserted: boolean,
): Promise<Agents.Making> {
  try {
    return await AgentsClient.startMaking(
      await makerAccess(access, makerId),
      { accountId: makerId },
      body,
    );
  } catch (error) {
    if (inserted && isRefusal(error))
      AgentsSql.deleteUnmade(access.context.sql, body.childId);
    throw error;
  }
}

/** A 4xx: nothing was done. Anything else may have happened before its answer was lost. */
const isRefusal = (error: unknown): boolean =>
  error instanceof HttpError && error.status >= 400 && error.status < 500;

/**
 * Not an agent that has been given a saved key, nor one above an agent that has: 403 `agent-has-keys`.
 * For a limited token replacing its tokens. Whoever holds the new one is that agent, and an agent can
 * start those below it and tell them what to do with their keys, which the limited token itself can't.
 * Every other way to an agent's token takes someone who can already do both. The agent's home says (1);
 * when it can't, nothing is replaced.
 */
async function requireNoKeys(
  access: Account.ContextAccess,
  agent: Account.BotDef & Account.ValFields,
): Promise<void> {
  const { env } = access.context;
  const keys = await TenantClient.agentKeys(
    {
      TenantDomain: env.TenantDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "reach",
        aud: ["repo"],
        acting: { for: agent.accountId },
        rid: access.rid,
      }),
    },
    { tenantId: agent.ownerId },
    agent.accountId,
  );
  if (keys.repoIds.length === 0 && !keys.below) return;
  throw new HttpError({
    status: 403,
    type: "agent-has-keys",
    message:
      (keys.repoIds.length > 0
        ? agent.login + " has been given a saved key"
        : "An agent under " + agent.login + " has been given a saved key") +
      ", so replacing its token takes an owner signed in to githost, not a limited token",
  });
}

/**
 * POST /tokens/replace: one new full token, shown once, in place of every credential the agent signed
 * in with; its children, roles, grant and sessions stay. Its person owner or an owner of its
 * organization (its Tenant says, 1), on a full credential or the token that manages the
 * organization's agents, when the agent is in its reach. Never a session's token, nor the agent
 * itself. On a token, the new one ends no later than it does. A revoked or retired agent is 409: this never restores one. The agent is recorded under
 * the caller's token (their Account, 1) before anything changes, and its new grant version goes to
 * its home (1); undelivered, the new token is still answered, and the agent waits for it.
 */
async function replaceTokens(
  access: Account.ContextAccess,
  now: number,
): Promise<Agents.Replaced> {
  const { context, rid } = access;
  const agent = context.entity;
  if (agent.type !== "Bot") throw notAnAgent();
  AccountOps.requireNotSession(access);
  const within = AccountOps.agentsTokenOf(access, agent.ownerId);
  const principal = AccountOps.principalOf(access);
  if (
    principal === undefined ||
    principal.kind !== "user" ||
    // The token manages an organization's agents, never its person's own.
    ((within !== undefined || !AccountOps.isPersonOwner(access)) &&
      !(await AccountOps.isOrgOwner(access)))
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only an agent's owner replaces its token",
    });
  const check = (): void => {
    if (within !== undefined) requireInReach(context, within);
  };
  check();
  if (within !== undefined) await requireNoKeys(access, agent);
  const tokenId = tokenUsed(access);
  if (tokenId !== null)
    await recordTokenAgent(access, principal.id, tokenId, agent.accountId);
  const { created, bumped } = await CredentialOps.replaceTokens(
    context,
    CredentialOps.giverOf(access),
    now,
    check,
  );
  if (bumped)
    await deliverGrantChange(access, "The token is replaced").catch(
      (error: unknown) => {
        // The new token is shown either way: a 503 would lose it, and the old ones are over.
        console.error("token replaced; its grant change is queued", rid, error);
      },
    );
  return { agent: selfKey(agent), token: created };
}

/** This agent as its owner's list names it. */
function selfKey(agent: Account.BotDef & Account.ValFields): Agents.Key {
  const slash = agent.login.indexOf("/");
  return {
    accountId: agent.accountId,
    ownerId: agent.ownerId,
    name: slash < 0 ? agent.login : agent.login.slice(slash + 1),
    login: agent.login,
    revoked: agent.revokedAt !== null,
  };
}

/** Record at `personId`'s Account (1) that their token issues `agentId` a token. */
async function recordTokenAgent(
  access: Account.ContextAccess,
  personId: number,
  tokenId: string,
  agentId: number,
): Promise<void> {
  const { context, rid } = access;
  await CredentialClient.addTokenAgent(
    {
      AccountDomain: context.env.AccountDomain,
      token: await signService({
        keys: context.env.SERVICE_KEYS,
        purpose: "tree",
        aud: ["auth"],
        acting: { for: personId },
        rid,
      }),
    },
    { accountId: personId },
    tokenId,
    { agentId },
  );
}

/**
 * Make an owned agent, or finish one the same creator's earlier attempt left half made. One an agent
 * makes is judged by that agent's own Account, which gives its chain (startMaking).
 */
async function makeOwned(
  access: Account.ContextAccess,
  body: Agents.CreateBody,
  lineage: Maker,
  now: number,
  firstToken: boolean,
  by: MadeBy = "auth",
): Promise<Made> {
  const { creatorId } = lineage;
  const { context, rid } = access;
  // Its first token goes to whoever asked: never to a browser a token opened.
  if (firstToken) AccountOps.refuseOpenedMaking(access);
  const owner = context.entity;
  const login = owner.login + "/" + body.name;
  let held = AgentsSql.selectLiveByName(context.sql, body.name);
  if (
    held !== undefined &&
    (held.made || held.placeholder || held.creatorId !== creatorId)
  )
    throw new HttpError({
      status: 422,
      type: "already_exists",
      message: login + " already exists",
    });
  const inserted = held === undefined;
  if (held === undefined) {
    const most = CapsOps.capOf(context, "agents");
    if (AgentsSql.selectLiveCount(context.sql) >= most)
      throw new HttpError({
        status: 422,
        type: "too_many_agents",
        message:
          owner.login +
          " has " +
          String(most) +
          " agents, as many as one owner may on this githost: retire one first, or ask a site " +
          "administrator to raise the limit for " +
          owner.login,
      });
    if (AgentsSql.retiredNameHeld(context.sql, body.name))
      throw new HttpError({
        status: 422,
        type: "already_exists",
        message:
          login +
          " was a retired agent's name: a name isn't given to another agent",
      });
    PlanOps.requireAgentRoom(context);
    if (owner.type === "Organization") await requireNoTeam(access, body.name);
    const accountId = await nextId(context);
    // After the await: the name may have been taken meanwhile.
    if (AgentsSql.selectLiveByName(context.sql, body.name) !== undefined)
      throw new HttpError({
        status: 422,
        type: "already_exists",
        message: login + " already exists",
      });
    held = AgentsSql.insertOwned(context.sql, {
      accountId,
      name: body.name,
      displayName: body.displayName ?? body.name,
      creatorId,
      createdAt: now,
      placeholder: false,
    });
  }
  const agentRef: Account.Ref = { accountId: held.accountId };
  let { chain } = lineage;
  let grantVersion: number | undefined;
  let { grant } = body;
  // A person's grant is their choice (#105); an agent's child holds its maker's, if a person made one.
  let chosen = by === "person" ? choiceOf(creatorId, grant, now) : null;
  let budgetId: number | undefined;
  if (by === "agent")
    ({ chain, grantVersion, grant, chosen, budgetId } = await startMaking(
      access,
      creatorId,
      { childId: held.accountId, grant: body.grant, budget: body.budget },
      inserted,
    ));
  const construct = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "create",
    aud: ["auth"],
    acting: { for: owner.accountId },
    rid,
  });
  try {
    await AccountClient.createAccount(
      { AccountDomain: context.env.AccountDomain, token: construct },
      agentRef,
      {
        accountId: held.accountId,
        login,
        type: "Bot",
        name: held.displayName,
        ownerId: owner.accountId,
        grant,
        chosen,
        creatorId,
        chain,
        budget: body.budget,
        budgetId,
      },
    );
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 409)) {
      // Refused: there's no account, so what its maker set aside for it comes back.
      if (by === "agent" && isRefusal(error)) {
        await AgentsClient.cancelMaking(
          await makerAccess(access, creatorId),
          { accountId: creatorId },
          String(held.accountId),
        );
        AgentsSql.deleteUnmade(context.sql, held.accountId);
      }
      throw error;
    }
    // An attempt that stopped partway constructed it, with that attempt's grant, not this body's.
    await requireMadeWith(
      access,
      agentRef,
      login,
      { grant, budget: body.budget },
      by,
    );
  }
  // The directory's display index names it for the fronts (design/directory.md, "Agents' names"):
  // an upsert, so a retried creation writes it again harmlessly.
  await putAgent(
    {
      reads: reads(context.env.directory),
      expected: DIRECTORY_MIGRATIONS.length,
    },
    {
      id: held.accountId,
      ownerId: owner.accountId,
      name: body.name,
      makerId: creatorId,
    },
  );
  // For its creator, who the token is recorded as made by (it ends if they leave its org).
  const token = firstToken
    ? await CredentialClient.issueToken(
        {
          AccountDomain: context.env.AccountDomain,
          token: await signService({
            keys: context.env.SERVICE_KEYS,
            purpose: "issue",
            aud: ["auth"],
            acting: { for: creatorId },
            rid,
          }),
        },
        agentRef,
        {
          ...FIRST_TOKEN,
          madeWith: CredentialOps.giverOf(access).madeWith,
          expires:
            lineage.tokenEnd === null
              ? { kind: "never" }
              : { kind: "at", at: lineage.tokenEnd },
        },
      )
    : null;
  // Its creator records the child a revoke reaches it through: here when the creator is the owner,
  // else at the creator's own Account (1), before it counts as made. An agent's maker recorded it
  // already: told again now it exists, a revoke that ran, or a grant that narrowed, meanwhile reaches it.
  if (creatorId !== owner.accountId)
    await AgentsClient.addChild(
      await makerAccess(access, creatorId),
      { accountId: creatorId },
      { childId: held.accountId, tokenId: lineage.tokenId, grantVersion },
    );
  // Made: it counts among the owner's agents.
  const made = context.storage.transactionSync(() => {
    const marked = AgentsSql.markMade(context.sql, held.accountId);
    if (creatorId === owner.accountId)
      TreeSql.insertChild(context.sql, held.accountId, now);
    if (creatorId === owner.accountId && lineage.tokenId !== null)
      CredentialSql.insertTokenAgent(
        context.sql,
        lineage.tokenId,
        held.accountId,
        now,
      );
    return marked;
  });
  return { agent: keyOf(context.entity, made ?? held), chain, token };
}

/** POST /agents/restore's body: main's restore fields (scripts/backup.ts), 422 when malformed. */
function parseRestoreBody(body: unknown): Agents.RebuildBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { name, displayName, creator, grant, token } = body;
  if (typeof name === "string" && reservedAgentName(name))
    throw invalid(`invalid login: "${name}" is reserved`);
  if (typeof name !== "string" || !validAgentName(name))
    throw invalid(
      "name: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit",
    );
  if (
    displayName !== null &&
    (typeof displayName !== "string" || displayName.length > Account.MAX_NAME)
  )
    throw invalid("displayName: null or at most " + Account.MAX_NAME);
  if (creator !== null && (typeof creator !== "string" || creator.length > 201))
    throw invalid("creator: null or a login");
  if (grant !== null && grant !== "pending" && grant !== "empty")
    throw invalid('grant: null, "pending" or "empty"');
  if (typeof token !== "boolean") throw invalid("token: true or false");
  return {
    name,
    displayName,
    creator: creator === "" ? null : creator,
    grant,
    token,
  };
}

/**
 * The lineage a restored agent's creator gives it, by login: the owner itself (a person's agent),
 * any person here (an organization's, the directory, 1), or another of this owner's agents, whose
 * chain is walked up this owner's own list (no call). Undefined when the creator isn't here, isn't
 * one who could have made it, or its chain is already as long as a chain may be.
 */
async function restoredLineage(
  context: Account.Context,
  creator: string,
): Promise<Lineage | undefined> {
  const owner = context.entity;
  const slash = creator.indexOf("/");
  if (slash >= 0) {
    if (creator.slice(0, slash).toLowerCase() !== owner.login.toLowerCase())
      return undefined;
    const chain: number[] = [];
    let agent = AgentsSql.selectLiveByName(
      context.sql,
      creator.slice(slash + 1),
    );
    if (agent === undefined || !agent.made) return undefined;
    // Up this owner's agents to the person (or the organization) at the root.
    for (;;) {
      chain.push(agent.accountId);
      if (chain.length >= MAX_CLAIMS_CHAIN) return undefined;
      const up = agent.creatorId;
      agent = AgentsSql.selectOwned(context.sql, up);
      if (agent === undefined) {
        chain.push(up);
        break;
      }
    }
    const [first] = chain;
    return first === undefined ? undefined : { creatorId: first, chain };
  }
  if (owner.type === "User")
    return creator.toLowerCase() === owner.login.toLowerCase()
      ? { creatorId: owner.accountId, chain: [owner.accountId] }
      : undefined;
  const person = await accountByLogin(reads(context.env.directory), creator);
  return person !== undefined &&
    person.type === "User" &&
    !person.revoked &&
    person.retiredAt === undefined
    ? { creatorId: person.id, chain: [person.id] }
    : undefined;
}

/**
 * POST /agents/restore (S(api, admin): a site administrator, whom api asked auth about): an agent
 * rebuilt from a backup no wider than it was, as main's restoreTree. Made by its creator when that
 * resolves; else by the person who owns it, or for an organization's by the organization itself (a
 * root, as main's had none). An unresolved creator, a grant to come, or "empty" leaves it the empty
 * grant, no access, until a site administrator sets it once (PUT /grant). No token unless asked.
 */
async function restoreOwned(
  access: Account.ContextAccess,
  body: Agents.RebuildBody,
  now: number,
): Promise<Agents.Rebuilt> {
  const { context } = access;
  const owner = context.entity;
  if (owner.type === "Bot")
    throw invalid("An agent's agents are made by its owner");
  const asked =
    body.creator === null
      ? undefined
      : await restoredLineage(context, body.creator);
  const creator: Agents.Rebuilt["report"]["creator"] =
    body.creator === null ? "none" : asked === undefined ? "unresolved" : "ok";
  const lineage = asked ?? {
    creatorId: owner.accountId,
    chain: [owner.accountId],
  };
  const grant: Agents.Rebuilt["report"]["grant"] =
    body.grant === "empty" || creator === "unresolved"
      ? "empty"
      : body.grant === "pending"
        ? "pending"
        : "none";
  const made = await makeOwned(
    access,
    {
      name: body.name,
      displayName: body.displayName,
      budget: null,
      grant: grant === "none" ? null : Agents.EMPTY_GRANT,
    },
    // A site administrator's restore, which api asked auth about: no token of the creator's made it.
    { ...lineage, tokenId: null, tokenEnd: null },
    now,
    body.token,
  );
  return { agent: made.agent, token: made.token, report: { creator, grant } };
}

/** POST /agents/placeholders' body: a name as an agent's, and the identity's time. 422 when malformed. */
function parsePlaceholderBody(
  body: unknown,
  now: number,
): Agents.PlaceholderBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { name, createdAt } = body;
  if (typeof name === "string" && reservedAgentName(name))
    throw invalid(`invalid login: "${name}" is reserved`);
  if (typeof name !== "string" || !validAgentName(name))
    throw invalid(
      "name: letters, digits and single hyphens, at most 39, starting and ending with a letter or digit",
    );
  if (createdAt !== null && !(isId(createdAt) && createdAt <= now))
    throw invalid(
      "created_at: null, or a time in the past (shown as when it was made)",
    );
  return { name, createdAt };
}

/**
 * Who may make a placeholder here (rev-auth): an owner of the organization (its Tenant says, 1) on a
 * full credential or their token that manages its agents, never a session's; or one of its agents
 * under the deputy rules: its person still an owner (1), and its own grant with agents: write that
 * hasn't ended (its Account, 1). Or a site administrator restoring a backup (S(api, admin), whom api
 * asked auth about), for a retired agent its history names. Who it is, for the audit log.
 */
async function requirePlaceholderMaker(
  access: Account.ContextAccess,
  now: number,
): Promise<number> {
  const { context } = access;
  const org = context.entity;
  const principal = AccountOps.principalOf(access);
  if (org.type !== "Organization")
    throw invalid("Placeholders are an organization's");
  const { caller } = access;
  if (
    caller.kind === "claims" &&
    caller.opened.iss === "api" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.purpose === "admin" &&
    caller.opened.claims.acting.kind === "for"
  )
    return caller.opened.claims.acting.id;
  const refused = new HttpError({
    status: 403,
    type: "forbidden",
    message:
      "Only an owner of " +
      org.login +
      ", or one of its agents with agents: write, makes its placeholders",
  });
  if (principal === undefined) throw refused;
  if (principal.kind === "user") {
    AccountOps.requireNotSession(access);
    // A token: only one that manages this organization's agents (else 403 here).
    AccountOps.agentsTokenOf(access, org.accountId);
    if (
      !(await AccountOps.orgStandingOf(access, org.accountId, principal.id))
        .owner
    )
      throw refused;
    return principal.id;
  }
  if (principal.kind !== "agent" || principal.owner !== org.accountId)
    throw refused;
  AccountOps.requireFullCredential(access);
  const person = principal.chain.find(
    (id) => !isAgentId(id) && id !== org.accountId,
  );
  if (
    person === undefined ||
    !(await AccountOps.orgStandingOf(access, org.accountId, person)).owner
  )
    throw refused;
  const { covers } = await grantAt(access, principal.id);
  if (
    covers !== null &&
    (covers.scopes["agents"] !== "write" ||
      (covers.expiresAt !== null && covers.expiresAt <= now))
  )
    throw refused;
  return principal.id;
}

/**
 * POST /agents/placeholders, at an organization (product-head's import, rev-auth's conditions): an
 * agent `org/name` for an identity from before githost, made already retired, so history can name
 * it. It has no credential, no session, no budget and the empty grant, and every path that could
 * revive or empower an agent refuses it, as it does any retired agent. A name a real agent has or
 * had (live or retired) is 409, naming it, so an importer maps to that one and no twin is made; a
 * placeholder there already is answered again (200, `created: false`). Its organization is its
 * creator and the root of its chain; who made it, and when, is in its audit log. Calls: the
 * maker's (1–2), the team names (1), an id block (≤1), its construction (1), the directory's index
 * and its retirement there (2).
 */
async function makePlaceholder(
  access: Account.ContextAccess,
  raw: unknown,
  now: number,
): Promise<Agents.PlaceholderMade> {
  const { context } = access;
  const org = context.entity;
  const body = parsePlaceholderBody(raw, now);
  const by = await requirePlaceholderMaker(access, now);
  const login = org.login + "/" + body.name;
  const taken = (agent: AgentsSql.Owned, live: boolean): HttpError =>
    new HttpError({
      status: 409,
      type: "already_exists",
      message:
        login +
        (live ? " is an agent" : " was an agent") +
        " (id " +
        String(agent.accountId) +
        "): map to it, since a placeholder never takes a real agent's name",
    });
  const retired = AgentsSql.selectRetiredByName(context.sql, body.name);
  if (retired !== undefined) {
    if (!retired.placeholder) throw taken(retired, false);
    return { agent: keyOf(org, retired), created: false };
  }
  let held = AgentsSql.selectLiveByName(context.sql, body.name);
  // Live: a real agent (409), or a placeholder a call that stopped partway left, finished here.
  if (held !== undefined && !held.placeholder) throw taken(held, true);
  if (held === undefined) {
    await requireNoTeam(access, body.name);
    const accountId = await nextId(context);
    // After the awaits: the name may have been taken meanwhile.
    const live = AgentsSql.selectLiveByName(context.sql, body.name);
    const meanwhile =
      live ?? AgentsSql.selectRetiredByName(context.sql, body.name);
    if (meanwhile !== undefined) {
      if (!meanwhile.placeholder) throw taken(meanwhile, meanwhile === live);
      held = meanwhile;
    } else
      held = AgentsSql.insertOwned(context.sql, {
        accountId,
        name: body.name,
        displayName: body.name,
        creatorId: org.accountId,
        createdAt: now,
        placeholder: true,
      });
  }
  if (held.made) return { agent: keyOf(org, held), created: false };
  const agentRef: Account.Ref = { accountId: held.accountId };
  try {
    await AccountClient.createAccount(
      {
        AccountDomain: context.env.AccountDomain,
        token: await signService({
          keys: context.env.SERVICE_KEYS,
          purpose: "create",
          aud: ["auth"],
          acting: { for: org.accountId },
          rid: access.rid,
        }),
      },
      agentRef,
      {
        accountId: held.accountId,
        login,
        type: "Bot",
        name: held.displayName,
        ownerId: org.accountId,
        grant: Agents.EMPTY_GRANT,
        creatorId: org.accountId,
        chain: [org.accountId],
        budget: null,
        placeholder: { createdAt: body.createdAt ?? now, by },
      },
    );
  } catch (error) {
    // Constructed by an earlier attempt: only this owner makes this id, and only as a placeholder.
    if (!(error instanceof HttpError && error.status === 409)) throw error;
  }
  const writer = {
    reads: reads(context.env.directory),
    expected: DIRECTORY_MIGRATIONS.length,
  };
  // Named in the directory's index, and retired there: a front resolves its name for history only.
  await putAgent(
    writer,
    {
      id: held.accountId,
      ownerId: org.accountId,
      name: body.name,
      makerId: org.accountId,
      placeholder: true,
    },
    body.createdAt ?? now,
  );
  await markAgent(writer, held.accountId, {
    revoked: false,
    retired: true,
    makerId: org.accountId,
    at: now,
  });
  const made = AgentsSql.markPlaceholderMade(context.sql, held.accountId, now);
  return {
    agent: keyOf(
      org,
      made ?? AgentsSql.selectOwned(context.sql, held.accountId) ?? held,
    ),
    created: true,
  };
}

/**
 * Who may list the owner's agents: the owner itself (or a front acting on it), and at an
 * organization any of its members, as its Tenant says (1).
 */
async function requireOwnerReader(
  access: Account.ContextAccess,
): Promise<OwnerReader> {
  if (AccountOps.isSelf(access)) return "self";
  const { context } = access;
  const principal = AccountOps.principalOf(access);
  // A person, by hand or through their connector, which acts as them.
  if (
    context.entity.type !== "Organization" ||
    principal === undefined ||
    principal.kind === "agent"
  )
    throw forbidden();
  const standing = await AccountOps.orgStandingOf(
    access,
    context.entity.accountId,
    principal.id,
  );
  if (!standing.member) throw forbidden();
  return standing;
}

/** Who reads an owner's agents: the owner itself, or a member of its organization, and whether an owner. */
type OwnerReader =
  | "self"
  | { readonly owner: boolean; readonly member: boolean };

/** GET /agents?after=&limit=: a page of the owner's agents by name. */
async function listAgents(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Agents.Page> {
  // ?creator= narrows the page to the agents one account made: the owner may ask it of anyone, and
  // a creator (an agent, or an organization's member) of itself.
  const creatorText = params.get("creator");
  const creatorId = creatorText === null ? null : Number(creatorText);
  if (
    creatorId !== null &&
    (!Number.isSafeInteger(creatorId) || creatorId <= 0)
  )
    throw invalid("creator: an account id");
  if (creatorId === null || AccountOps.principalOf(access)?.id !== creatorId)
    await requireOwnerReader(access);
  const { context } = access;
  const limit = limitOf(params);
  const skip = skipParam({ searchParams: params });
  const rows = AgentsSql.pageOwned(
    context.sql,
    params.get("after"),
    limit,
    creatorId,
    skip,
  );
  const page = rows.slice(0, limit);
  const listings = AgentsSql.selectListings(
    context.sql,
    page.map((a) => a.accountId),
  );
  return {
    agents: await listedOf(
      access,
      page.flatMap((a) => {
        const one = listings.get(a.accountId);
        return one === undefined ? [] : [one];
      }),
    ),
    next: rows.length > limit ? (page.at(-1)?.name ?? null) : null,
    total:
      creatorId === null
        ? AgentsSql.selectLiveCount(context.sql)
        : AgentsSql.selectCreatedCount(context.sql, creatorId),
  };
}

/** A page's size from ?limit=: DEFAULT_PAGE, at most MAX_PAGE. */
function limitOf(params: URLSearchParams): number {
  const limitText = params.get("limit");
  const limit = limitText === null ? DEFAULT_PAGE : Number(limitText);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE)
    throw invalid("limit: 1 to " + MAX_PAGE);
  return limit;
}

/**
 * Each agent of a page as the owner's list shows it: where the tree has it (here), and its state as
 * its home Tenant's listing row keeps it, whether its chain's head left the org included (1 call for
 * the page, S(auth, listing)). An agent the Tenant has no row for yet shows no run, spend or stop.
 */
async function listedOf(
  access: Account.ContextAccess,
  page: readonly AgentsSql.Listing[],
): Promise<Agents.Listed[]> {
  const { context } = access;
  const rows = await homeRows(
    access,
    page.map((agent) => agent.accountId),
  );
  return page.map((agent) => {
    const row = rows.get(agent.accountId);
    const spend = row?.spend ?? null;
    return {
      key: keyOf(context.entity, agent),
      displayName: agent.displayName,
      createdAt: agent.createdAt,
      creatorId: agent.creatorId,
      creatorLeft: row?.creatorLeft ?? false,
      session:
        row === undefined
          ? { state: "none", since: null, session: null }
          : row.run,
      usage: null,
      budget:
        spend === null
          ? null
          : {
              budget: spend.budget,
              spent: spend.spent,
              allotted: spend.allotted,
              unpriced: [],
              exhaustedAt: spend.exhaustedAt,
            },
      goal: row?.goal ?? null,
      stop: row?.stop ?? null,
      changedAt: row?.changedAt ?? 0,
      readyForYou: row?.readyForYou ?? false,
      path: agent.path,
      depth: agent.depth,
      created: agent.created,
    };
  });
}

/** The home Tenant's listing rows of `ids` (the owner's agents), by id: one call, none for none. */
async function homeRows(
  access: Account.ContextAccess,
  ids: readonly number[],
): Promise<ReadonlyMap<number, TenantClient.Listing.Listed>> {
  if (ids.length === 0) return new Map();
  const { env, entity } = access.context;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "listing",
    aud: ["repo"],
    acting: { for: entity.accountId },
    rid: access.rid,
  });
  const { agents } = await TenantClient.listingRows(
    { TenantDomain: env.TenantDomain, token },
    { tenantId: entity.accountId },
    ids,
  );
  return new Map(agents.map((a) => [a.accountId, a]));
}

const TREE_DEPTH = 4;
const MAX_TREE_DEPTH = 8;

/**
 * GET /agents?tree=1&under=&depth=&after=&limit=: the agents below `under` (an account id), or
 * every agent from the top, nested: depth first by name, each with its depth and how many it made,
 * `depth` levels down (default 4, at most 8) and a page of `limit` at a time; `next` continues.
 * The owner's readers may ask it of anyone, and an account of itself or of an agent below it.
 */
async function listTree(
  access: Account.ContextAccess,
  params: URLSearchParams,
): Promise<Agents.TreePage> {
  const { context } = access;
  const underText = params.get("under");
  const under = underText === null ? null : Number(underText);
  if (under !== null && (!Number.isSafeInteger(under) || under <= 0))
    throw invalid("under: an account id");
  const principal = AccountOps.principalOf(access);
  const me = principal?.id;
  const reader =
    under === null ||
    me === undefined ||
    (me !== under && !AgentsSql.isBelow(context.sql, under, me))
      ? await requireOwnerReader(access)
      : null;
  // Whether the caller may start one, as StopOps.standingOf would judge it, from what's read here.
  const mayStart = (r: AgentsSql.InTree): boolean => {
    if (principal === undefined) return false;
    if (principal.kind === "agent")
      return AgentsSql.isBelow(context.sql, r.accountId, principal.id);
    if (reader === "self") return true;
    if (reader === null) return false;
    // A connector acts for a person, never as an organization's owner.
    return (
      (reader.owner && principal.kind === "user") ||
      (reader.member && r.top === principal.id)
    );
  };
  const depthText = params.get("depth");
  const depth = depthText === null ? TREE_DEPTH : Number(depthText);
  if (!Number.isSafeInteger(depth) || depth < 1 || depth > MAX_TREE_DEPTH)
    throw invalid("depth: 1 to " + String(MAX_TREE_DEPTH));
  const limit = limitOf(params);
  const rows = AgentsSql.pageTree(
    context.sql,
    under,
    depth,
    params.get("after"),
    limit,
  );
  const page = rows.slice(0, limit);
  const listings = AgentsSql.selectListings(
    context.sql,
    page.map((r) => r.accountId),
  );
  const listed = await listedOf(
    access,
    page.flatMap((r) => {
      const one = listings.get(r.accountId);
      return one === undefined ? [] : [one];
    }),
  );
  const byId = new Map(listed.map((l) => [l.key.accountId, l]));
  return {
    agents: page.flatMap((r) => {
      const one = byId.get(r.accountId);
      // What it's on: the viewer may not read its repository (AgentsInTree), in `goal`.
      return one === undefined
        ? []
        : [
            {
              ...one,
              depth: r.depth,
              children: r.children,
              mayStart: mayStart(r),
            },
          ];
    }),
    next: rows.length > limit ? (page.at(-1)?.path ?? null) : null,
  };
}

/** GET /agents/:name: the live agent the name names. Anything else is the one 404. */
function resolveAgent(access: Account.ContextAccess, name: string): Agents.Key {
  const agent = AgentsSql.selectLiveByName(access.context.sql, name);
  if (agent === undefined || !agent.made)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  return keyOf(access.context.entity, agent);
}

/**
 * GET /tree's cascade (TreeState): a retirement's hand-back while it runs (its work too), else a revocation running
 * through this account's children.
 */
function cascadeOf(
  sql: SqlStorage,
  retiredAt: number | null,
): Agents.Cascade | null {
  const state = TreeSql.selectState(sql);
  if ((state.retirePhase !== null || state.workPending) && retiredAt !== null)
    return {
      kind: "retire",
      startedAt: retiredAt,
      phase: state.retirePhase === "children" ? "children" : "work",
      childrenMoved: state.moved,
      // Its repositories, then its issues and pull requests.
      itemsHanded: state.handed + state.workHanded,
    };
  return state.cascadeAt === null
    ? null
    : { kind: "revoke", startedAt: state.cascadeAt, revoked: state.reached };
}

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** PUT /agents/listed's body: the agent's row, as of `at` (its clock). */
function parseListedMark(body: unknown): Agents.ListedMark {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { revoked, retired, creatorId, at } = body;
  if (typeof revoked !== "boolean") throw invalid("revoked: a boolean");
  if (typeof retired !== "boolean") throw invalid("retired: a boolean");
  if (!isId(creatorId)) throw invalid("creatorId: the agent's creator, by id");
  if (!isId(at))
    throw invalid("at: the agent's time of the mark, in milliseconds");
  return { revoked, retired, creatorId, at };
}

/**
 * PUT /agents/listed, at the owner: the agent auth acts for marks its row in the owner's list (its
 * tree/step saga). The directory's row takes the mark first (1: revoked or live again, and a
 * retirement, ordered by the mark's time), so a front never resolves a retired name to it again
 * and the administrators' list says when it's revoked; then the name is freed here. An older mark than the last changes nothing; an agent
 * the owner hasn't made is 404.
 */
async function markListed(
  access: Account.ContextAccess,
  mark: Agents.ListedMark,
): Promise<Agents.ListedMarked> {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "auth" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw forbidden();
  const agentId = caller.opened.claims.acting.id;
  const notFound = (): HttpError =>
    new HttpError({ status: 404, type: "not-found", message: "Not Found" });
  if (AgentsSql.selectOwned(context.sql, agentId) === undefined)
    throw notFound();
  await markAgent(
    {
      reads: reads(context.env.directory),
      expected: DIRECTORY_MIGRATIONS.length,
    },
    agentId,
    {
      revoked: mark.revoked,
      retired: mark.retired,
      makerId: mark.creatorId,
      at: mark.at,
    },
  );
  const marked = context.storage.transactionSync(() => {
    const m = AgentsSql.markListed(context.sql, agentId, mark);
    // Those below a moved agent follow it a page at a time, on this owner's queue.
    if (m !== undefined && m !== false && m.repath !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "agents/repath", ...m.repath },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    return m;
  });
  if (marked === undefined) throw notFound();
  return { applied: marked !== false };
}

export {
  coverOf,
  isOrgAgent,
  recordTokenAgent,
  replaceTokens,
  requireAgentsWrite,
  requireWithinChosen,
  grantAt,
  requireInReach,
  requireStartsAgents,
  requireChoiceWithin,
  recordChoice,
  selfKey,
  tokenUsed,
  bumpGrantVersion,
  requireFreshSeal,
  retellStop,
  constructGrant,
  deliverGrantChange,
  ACCEPTANCE_ORG_ID,
  createAcceptanceAgent,
  createAgent,
  parseRestoreBody,
  restoreOwned,
  makePlaceholder,
  listAgents,
  listTree,
  markListed,
  parseListedMark,
  parseAcceptanceAgentBody,
  parseAgentCreateBody,
  resolveAgent,
  getGrant,
  getTree,
  parseGrant,
  parseGrantBody,
  parseVersion,
  sealGrantVersion,
  sameGrant,
  setGrant,
  withinGrant,
  writeGrant,
};
