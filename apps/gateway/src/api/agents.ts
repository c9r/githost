// Agents people and orgs own, and the profile write (MODEL.md §1; docs/api/accounts.md "Agents you own"):
//   PATCH  /api/v3/user                                  {name?, bio?} → the User
//   GET    /api/v3/user/agents?per_page&after            the caller's agents, by login
//   POST   /api/v3/user/agents                           {login, name?} → 201 Agent, login `owner/login`
//   DELETE /api/v3/user/agents/:login                    revoke (sticky) → 204
//   POST   /api/v3/user/agents/:login/restore            undo a revocation → Agent
//   POST   /api/v3/users/:login/retire                   retire it for good, handing back → 202 Agent
//   PATCH  /api/v3/user/agents/:login                    {rate_limit: {core?, graphql?} | null} → {login, rate_limit}
//   …and the same under /api/v3/orgs/:org/agents for the org's owners (members may list).
// An agent's tokens are /api/v3/users/:agent/tokens (api/tokens.ts), which its owner manages.
// Listing adds one Index call per page (repos_count, pushed_at, last_active_at).
// Subrequests per request, besides the router's authentication: at most 5 (creating an org's
// agent: the org's owner view, its list, the directory, the agent's Account DO, the list again).
import { tokensOut } from "../runners/sessions-routes";
import * as BudgetSql from "../runners/budget-sql";
import { usd } from "../runners/prices";
import { CASCADE_BUDGET } from "../accounts/cascade";
import type { AccountInfo, OwnedAgent } from "../accounts/account";
import { MAX_AGENTS, MAX_CHAIN } from "../accounts/account";
import { exceeds, parseGrant, repoIds } from "../accounts/grant";
import type { AgentGrant, ChainLink } from "../auth/can";
import { createAccount } from "../accounts/create";
import {
  ACCEPTANCE_ORG,
  invalidLogin,
  scopedLogin,
  scopedParts,
  validAccountLogin,
  validAgentName,
  validLogin,
} from "../accounts/names";
import {
  runnerQueueStub,
  type Env,
  accountStub,
  accountStubByLogin,
  ownerStub,
} from "../env";
import { actorOf, type EventActor } from "../events/emit";
import { ownValue } from "../own";
import { csrf, HttpError } from "./http";
import { ghRefusal } from "../plans/plans-refusal";
import { limitsOf, validCaps } from "../accounts/ratelimit";
import { fullUser, iso, textOrNull } from "./shapes";
import { grantJson } from "../accounts/grant";
import {
  ghFail,
  ghJson,
  pageResponse,
  paging,
  type Route,
  type V3Ctx,
} from "./v3";
import { param } from "./param";
import { setCreator, setRetired, setRevoked } from "../directory/accounts-d1";
import { tenantStub } from "../env";

const MAX_NAME = 255;
const MAX_BIO = 160;

export type Owner = {
  login: string;
  type: "User" | "Organization";
  id?: number;
};

type Stats = {
  repos: number;
  pushedAt: number | null;
  activeAt?: number | null;
};

/** What a created agent shows beyond the list's row (V2): its chain and grant, at creation. */
type Tree = {
  chain: ChainLink[];
  grant: AgentGrant | null;
  names: Map<number, string>;
};

export { grantJson } from "../accounts/grant";

function agentShape(
  origin: string,
  owner: Owner,
  a: OwnedAgent,
  st?: Stats,
  tree?: Tree,
) {
  return {
    login: a.login,
    id: a.id,
    type: "Bot",
    name: textOrNull(a.name),
    agent_owner: { login: owner.login, type: owner.type },
    // V2: who made it, a person or an agent (null: a root, or made before V2 by an org's owner).
    creator: a.creator ?? null,
    ...(tree !== undefined
      ? {
          chain: tree.chain.map((l) => ({
            login: l.login,
            id: l.id,
            type: l.type,
          })),
          grant: grantJson(tree.grant, tree.names),
        }
      : {}),
    created_at: iso(a.createdAt),
    revoked: a.revoked,
    // githost's: its session's compact state (running, asleep, …; `none`), lists only.
    ...(a.session !== undefined
      ? {
          session: { state: a.session.state, since: iso(a.session.since) },
        }
      : {}),
    // githost's: its reported usage across its sessions, and what its session is doing.
    ...(a.usage !== undefined
      ? {
          reported_usage:
            a.usage === null
              ? null
              : {
                  ...tokensOut(a.usage.tokens),
                  activity: a.usage.activity,
                  activity_since: iso(a.usage.activitySince),
                },
        }
      : {}),
    // githost's (V9): its budget in notional USD, what its sessions reported spending at list
    // prices, and what it handed down; null: none set and nothing spent yet.
    ...(a.budget !== undefined
      ? { budget: a.budget === null ? null : BudgetSql.budgetOut(a.budget) }
      : {}),
    html_url: `${origin}/${encodeURIComponent(a.login)}`,
    // Lists only: what it reaches and when it last pushed, from the index.
    ...(st !== undefined
      ? {
          repos_count: st.repos,
          pushed_at: iso(st.pushedAt),
          last_active_at: iso(st.activeAt ?? null),
        }
      : {}),
  };
}

/** Writes refuse fine-grained tokens (they act for repositories, not for the account). */
function fullCredential(c: V3Ctx): void {
  csrf(c.req, c.url, c.auth!);
  if (c.subject.token !== null)
    ghFail(
      403,
      "fine-grained tokens can't manage the account; use a session or a full-access token",
    );
}

async function jsonBody(c: V3Ctx): Promise<Record<string, unknown>> {
  try {
    const v: unknown = await c.req.json();
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : ghFail(400, "Problems parsing JSON");
  } catch {
    return ghFail(400, "Problems parsing JSON");
  }
}

/** The caller as an owner of agents: a person (the administrator token has no account). */
function me(c: V3Ctx): AccountInfo {
  const a = c.auth?.account ?? null;
  if (a === null)
    return ghFail(422, "the administrator token has no account of its own");
  return a;
}

const by = (c: V3Ctx): EventActor =>
  actorOf(c.actor.name, c.actor.kind, c.subject.id);

// ---- profile ----

async function patchUser(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const a = me(c);
  const v = await jsonBody(c);
  const p: { name?: string; bio?: string } = {};
  for (const [k, max] of [
    ["name", MAX_NAME],
    ["bio", MAX_BIO],
  ] as const) {
    const x = v[k];
    if (x === undefined) continue;
    if (x !== null && typeof x !== "string")
      ghFail(422, `${k} must be a string`);
    const s = ((x as string | null) ?? "").trim();
    if (s.length > max) ghFail(422, `${k} is at most ${max} characters`);
    p[k] = s;
  }
  const out =
    (await accountStub(c.env, a).setProfile(p)) ?? ghFail(404, "Not Found");
  return ghJson(
    fullUser(c.origin, {
      id: out.id,
      login: out.login,
      type: out.type === "Bot" ? "Bot" : "User",
      siteAdmin: out.siteAdmin,
      owner: out.owner,
      ownerType: out.ownerType,
      name: textOrNull(out.name),
      bio: textOrNull(out.bio),
      createdAt: out.createdAt,
    }),
  );
}

// ---- agents ----

/** The owner a request's path names, and whether the caller may change its agents. */
/**
 * The owner's agent a route names: its full login (`acme/reviewer`), or its name alone (`reviewer`)
 * under the owner the route is about. A full login of another owner's agent stays as given, so
 * the owner's list (ownsAgent) refuses it.
 */
/** An owner's agent by its full or bare name; the acceptance org's agents keep bare logins. */
const owned = (owner: string, raw: string): string =>
  scopedParts(raw) !== null || owner.toLowerCase() === ACCEPTANCE_ORG
    ? raw
    : scopedLogin(owner, raw);

export async function ownerOf(
  c: V3Ctx,
  write: boolean,
): Promise<Owner & { id: number }> {
  const org = c.params.org;
  if (org === undefined) {
    const a = me(c);
    if (a.type !== "User") ghFail(403, "only people own agents");
    return { login: a.login, type: "User", id: a.id };
  }
  if (org.toLowerCase() === ACCEPTANCE_ORG && !c.subject.siteAdmin)
    ghFail(404, "Not Found");
  // The anonymous subject's login is empty: it asks as no one.
  const view = await accountStubByLogin(c.env, org).ownerView(
    c.subject.login === "" ? null : c.subject.login,
  );
  if (view === null || view.type !== "Organization")
    return ghFail(404, "Not Found");
  const role = view.membership?.role ?? null;
  if (!c.subject.siteAdmin) {
    if (role === null) ghFail(404, "Not Found");
    if (write && role !== "owner") ghFail(403, "organization owners only");
  }
  return { login: view.login, type: "Organization", id: view.id };
}

/**
 * An agent's own list (V2): the agents it made, from the directory by creator, a page by login.
 * One D1 query; no stats (its owner's list has them).
 */
async function listMade(c: V3Ctx, me: AccountInfo): Promise<Response> {
  const pg = paging(c.url);
  const after = c.url.searchParams.get("after") ?? "";
  const owner: Owner = {
    login: me.owner ?? "",
    type: me.ownerType === "Organization" ? "Organization" : "User",
  };
  // From its owner's list, where each agent's compact session state is kept: one call.
  const { rows, total } =
    me.owner === null
      ? { rows: [], total: 0 }
      : await ownerStub(c.env, me.owner, me.ownerId).agentsPage(
          after,
          pg.perPage + 1,
          after === "" ? Math.min((pg.page - 1) * pg.perPage, MAX_AGENTS) : 0,
          me.login,
        );
  const page = rows
    .slice(0, pg.perPage)
    .map((r) => agentShape(c.origin, owner, r));
  return pageResponse(
    c,
    pg,
    page,
    rows.length > pg.perPage,
    after === "" ? total : undefined,
  );
}

async function listAgents(c: V3Ctx): Promise<Response> {
  const caller = c.auth?.account ?? null;
  if (c.params.org === undefined && caller?.type === "Bot")
    return listMade(c, caller);
  const owner = await ownerOf(c, false);
  const pg = paging(c.url);
  const after = c.url.searchParams.get("after") ?? "";
  const skip = after === "" ? (pg.page - 1) * pg.perPage : 0;
  if (skip >= MAX_AGENTS) return pageResponse(c, pg, [], false);
  const { rows, total } = await accountStub(c.env, owner).agentsPage(
    after,
    pg.perPage + 1,
    skip,
  );
  const page = rows.slice(0, pg.perPage);
  const more = rows.length > pg.perPage;
  // What each can reach and when it last pushed: one call to the owner's tenant (every agent of
  // one owner lives there), by the owner's id.
  const stats: Record<string, Stats> =
    page.length > 0
      ? await tenantStub(c.env, owner.id).agentStats(
          page.map((a) => ({ login: a.login, id: a.id })),
        )
      : {};
  const res = pageResponse(
    c,
    pg,
    page.map((a) =>
      agentShape(
        c.origin,
        owner,
        a,
        ownValue(stats, a.login) ?? {
          repos: 0,
          pushedAt: null,
          activeAt: null,
        },
      ),
    ),
    more,
    // Asked by page, the total too (x-total-count and Link last): "128 agents".
    after === "" ? total : undefined,
  );
  // `next` continues after the page's last login, so every page costs one bounded call.
  const link = res.headers.get("link");
  const last = page.at(-1);
  if (more && link !== null && last !== undefined)
    res.headers.set(
      "link",
      link.replace(/<([^>]*)>; rel="next"/, (_m, u: string) => {
        const n = new URL(u);
        n.searchParams.set("after", last.login);
        n.searchParams.delete("page");
        return `<${n.href}>; rel="next"`;
      }),
    );
  return res;
}

/**
 * The new agent's place in the tree (V2): its owner (the namespace and billing root), creator,
 * chain (creator first, ending at a person) and grant, checked within the creator's. An agent
 * creating one gives it its own owner and must give a grant; a person or an org's owner may.
 */
async function treeOf(
  c: V3Ctx,
  v: Record<string, unknown>,
): Promise<{
  owner: Owner;
  creator: { id: number; login: string } | null;
  chain: ChainLink[];
  grant: AgentGrant | null;
  names: Map<number, string>;
  /** V9: its budget, micro-dollars (grant.budget_usd); null: none given. */
  budget: number | null;
}> {
  const caller = c.auth?.account ?? null;
  const asAgent = c.params.org === undefined && caller?.type === "Bot";
  let owner: Owner;
  if (asAgent) {
    if (caller.owner === null)
      return ghFail(403, "this agent has no owner to make agents for");
    owner = {
      login: caller.owner,
      type: caller.ownerType === "Organization" ? "Organization" : "User",
      ...(caller.ownerId === null ? {} : { id: caller.ownerId }),
    };
  } else {
    if (c.params.org !== undefined && caller?.type === "Bot")
      ghFail(403, "agents make agents through POST /api/v3/user/agents");
    owner = await ownerOf(c, true);
  }
  // The creator: the caller (a person, an org's owner, an agent); the administrator token makes roots.
  const creator =
    caller === null ? null : { id: caller.id, login: caller.login };
  const chain: ChainLink[] =
    caller === null
      ? []
      : [
          {
            id: caller.id,
            login: caller.login,
            type: caller.type === "Bot" ? "Bot" : "User",
          },
          ...(asAgent ? caller.chain : []),
        ];
  if (chain.length > MAX_CHAIN)
    ghFail(
      422,
      `an agent's chain is at most ${MAX_CHAIN} deep (this one would be ${chain.length})`,
    );
  if (v.grant === undefined || v.grant === null) {
    if (asAgent)
      ghFail(
        422,
        "an agent making an agent gives it a grant: {permissions, repositories, refs?, paths?, expires_at?} within its own",
      );
    return {
      owner,
      creator,
      chain,
      grant: null,
      names: new Map(),
      budget: null,
    };
  }
  const input = parseGrant(v.grant);
  if (typeof input === "string") return ghFail(422, input);
  const ids =
    input.repositories === "all"
      ? new Map<string, number>()
      : await repoIds(c.env, input.repositories);
  const missing =
    input.repositories === "all"
      ? undefined
      : input.repositories.find((n) => !ids.has(n));
  if (missing !== undefined)
    ghFail(422, `grant.repositories: no repository ${missing}`);
  const grant: AgentGrant = {
    permissions: input.permissions,
    repositories:
      input.repositories === "all"
        ? "all"
        : input.repositories.map((n) => ids.get(n)!),
    refs: input.refs,
    paths: input.paths,
    expiresAt: input.expiresAt,
  };
  const names = new Map([...ids].map(([n, id]) => [id, n] as [number, string]));
  const excess = asAgent
    ? exceeds(grant, caller.grant, (id) => names.get(id) ?? `repository ${id}`)
    : null;
  if (excess !== null)
    ghFail(422, `the grant exceeds this agent's own: ${excess}`);
  return { owner, creator, chain, grant, names, budget: input.budget };
}

async function createAgent(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const v = await jsonBody(c);
  const tree = await treeOf(c, v);
  const owner = tree.owner;
  // An owned agent is `owner/name` (accounts/names.ts scopedLogin): `login` is the name, or the
  // whole login with this owner in front.
  const raw = typeof v.login === "string" ? v.login.trim() : "";
  const given = scopedParts(raw);
  if (given !== null && given.owner.toLowerCase() !== owner.login.toLowerCase())
    ghFail(
      422,
      `invalid login: ${raw} isn't ${owner.login}'s; give the name alone`,
    );
  const bare = given?.name ?? raw;
  if (!validAgentName(bare))
    ghFail(
      422,
      validLogin(bare)
        ? `invalid login: "${bare}" is reserved (a /users/{u}/… endpoint)`
        : invalidLogin("invalid login", bare),
    );
  const login = scopedLogin(owner.login, bare);
  const name =
    v.name === undefined || v.name === null
      ? ""
      : typeof v.name === "string"
        ? v.name.trim()
        : ghFail(422, "name must be a string");
  // Refused, as PATCH /user refuses it, not cut.
  if (name.length > MAX_NAME)
    ghFail(422, `name is at most ${MAX_NAME} characters`);
  // V9: an agent making one gives it a budget out of its own headroom, when it has a budget
  // (budgets only narrow, as grants do): allotted first, released if the agent isn't made. 1 call
  // (+ 1 to undo).
  const caller = c.auth?.account ?? null;
  const allotter =
    caller?.type === "Bot" && c.params.org === undefined ? caller : null;
  let allotted = false;
  if (allotter !== null) {
    const r = await accountStub(c.env, allotter).allotBudget(
      login,
      tree.budget,
      allotter.login,
    );
    if ("needs" in r)
      ghFail(
        422,
        `an agent with a budget gives each agent it makes one: grant.budget_usd, at most its headroom ($${usd(r.needs)})`,
      );
    if ("short" in r)
      ghFail(
        422,
        `grant.budget_usd exceeds this agent's headroom ($${usd(r.short)})`,
      );
    allotted = "state" in r;
  }
  // Released only while no agent was made (a refused place, a login taken): once its account
  // exists it holds the budget, and a later failure surfaces as itself.
  const made = { account: false };
  try {
    return await makeAgent(c, tree, login, name, made);
  } catch (e) {
    if (allotter !== null && allotted && tree.budget !== null && !made.account)
      await accountStub(c.env, allotter).releaseBudget(
        login,
        tree.budget,
        allotter.login,
      );
    throw e;
  }
}

async function makeAgent(
  c: V3Ctx,
  tree: Awaited<ReturnType<typeof treeOf>>,
  login: string,
  name: string,
  made: { account: boolean },
): Promise<Response> {
  const owner = tree.owner;
  const list = ownerStub(c.env, owner.login, owner.id ?? null);
  // Reserve the place first, so a full list never leaves an agent nobody lists.
  const r = await list.addAgent(login);
  if (r === "full") ghFail(422, `an owner has at most ${MAX_AGENTS} agents`);
  if (r === "exists") ghFail(422, "login taken");
  if (r === "team")
    ghFail(
      422,
      `${owner.login} has a team called ${scopedParts(login)?.name ?? login}: an organization's teams and agents share one set of names`,
    );
  if (typeof r === "object") {
    // The owner's plan allows no more agents (src/plans).
    const g = ghRefusal(r, c.origin);
    ghFail(403, g.message, g.extra);
  }
  const id = await createAccount(c.env, {
    login,
    type: "Bot",
    owner: owner.login,
    name,
    creator: tree.creator ?? undefined,
    grant: tree.grant ?? undefined,
    chain: tree.chain,
    budget: tree.budget ?? undefined,
  });
  if (id === undefined) {
    await list.dropAgent(login);
    ghFail(422, "login taken");
  }
  made.account = true;
  const budget =
    tree.budget === null ? null : { ...BudgetSql.NONE, budget: tree.budget };
  await list.agentMade(login, id!, name, tree.creator?.login ?? null, budget);
  return ghJson(
    agentShape(
      c.origin,
      owner,
      {
        login,
        id: id!,
        name,
        createdAt: Date.now(),
        revoked: false,
        creator: tree.creator?.login ?? null,
        budget,
      },
      undefined,
      tree,
    ),
    201,
  );
}

async function revokeAgent(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const owner = await ownerOf(c, true);
  const login = owned(owner.login, param(c, "login"));
  const list = accountStub(c.env, owner);
  if (!(await list.ownsAgent(login))) ghFail(404, "Not Found");
  // The security-critical step first: the agent's credentials end before any list says so; with
  // them, everything below it (V2-2, accounts/cascade.ts): a small subtree before this answers.
  // A site administrator's revoke is undone only by one (restoreAgent).
  await accountStubByLogin(c.env, login).revokeTree(
    by(c),
    CASCADE_BUDGET,
    true,
    c.subject.siteAdmin,
  );
  await Promise.all([
    list.markAgent(login, true),
    setRevoked(c.env, login, true),
  ]);
  return new Response(null, { status: 204 });
}

/**
 * POST /api/v3/users/:agent/retire (V2-3; accounts/retire.ts): by its creator, anyone in its
 * chain, its owner, an owner of the org that owns it, or a site administrator. Revokes it at once
 * and for good; its children and open work move up to its creator on its own alarm, a bounded
 * page at a time, which `cascade` shows. 202 when it starts, 200 when it was already retired.
 * Subrequests: the agent's Account 1 (+ the org's ownerView 1 and the Account again, for an org
 * owner not in its chain) + D1 1: at most 4.
 */
async function retireAgent(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const login = param(c, "login");
  if (!validAccountLogin(login)) ghFail(404, "Not Found");
  const stub = accountStubByLogin(c.env, login);
  const who = {
    id: c.auth?.account?.id ?? null,
    siteAdmin: c.subject.siteAdmin,
    orgOwner: false,
  };
  let r = await stub.retire(by(c), who);
  if ("check" in r) {
    const view = await accountStubByLogin(c.env, r.check).ownerView(
      c.subject.login === "" ? null : c.subject.login,
    );
    const owner =
      view?.type === "Organization" && view.membership?.role === "owner";
    r = owner
      ? await stub.retire(by(c), { ...who, orgOwner: true })
      : { denied: true };
  }
  if ("missing" in r) return ghFail(404, "Not Found");
  if ("denied" in r)
    return ghFail(
      403,
      "only its creator, someone above it in its chain, its owner, or an owner of the org that owns it may retire an agent",
    );
  if ("check" in r) return ghFail(403, "Forbidden");
  const a = r.account;
  if (!r.already) await setRetired(c.env, a.login, a.retiredAt!);
  // Its runner ends its session and deletes its folder, keeping its work first.
  if (r.runnerJob !== undefined)
    await runnerQueueStub(c.env, r.runnerJob.runner).enqueue(
      {
        kind: "retire",
        agent: r.runnerJob.jobAgent,
        session: r.runnerJob.session,
        by: c.subject.login,
      },
      r.runnerJob.owner,
    );
  const owner: Owner = {
    login: a.owner ?? "",
    type: a.ownerType === "Organization" ? "Organization" : "User",
  };
  const body = {
    ...agentShape(c.origin, owner, {
      login: a.login,
      id: a.id,
      name: a.name,
      createdAt: a.createdAt,
      revoked: true,
      creator: a.creator?.login ?? null,
    }),
    retired_at: iso(a.retiredAt),
    cascade: r.cascade,
  };
  return ghJson(body, r.already ? 200 : 202);
}

/**
 * POST /api/v3/users/:agent/adopt (V2-2, program agents-tree.md "Adoption"): its owner, or an
 * owner of the org that owns it, becomes its creator; its chain is re-stored (its own agents'
 * follow on its alarm) and it moves from its old creator's children to the adopter's. Its grant
 * stays: an adopter is a person, so any grant lies within theirs. The way back for an org's agent
 * whose creator left the org. Subrequests: authentication 1 + the agent's Account 1 (+ the org's
 * ownerView 1) + reparent 1 + D1 1 + the owner's list 1: at most 6.
 */
async function adoptAgent(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const me = c.auth?.account ?? null;
  if (me === null || me.type !== "User")
    return ghFail(
      403,
      "a person adopts an agent: its owner, or an owner of the org that owns it",
    );
  const login = param(c, "login");
  if (!validAccountLogin(login)) ghFail(404, "Not Found");
  const stub = accountStubByLogin(c.env, login);
  const a = await stub.profile();
  if (a === null || a.type !== "Bot") return ghFail(404, "Not Found");
  if (a.retiredAt !== null)
    ghFail(
      409,
      "a retired agent can't be adopted; its agents moved up to its creator",
    );
  const ownerLogin = a.owner ?? "";
  const ownerLc = ownerLogin.toLowerCase();
  if (ownerLc === "" || ownerLc === ACCEPTANCE_ORG)
    ghFail(403, "this agent has no owner who could adopt it");
  let may =
    a.ownerType !== "Organization" && ownerLc === me.login.toLowerCase();
  if (!may && a.ownerType === "Organization") {
    const view = await accountStubByLogin(c.env, ownerLogin).ownerView(
      me.login,
    );
    may = view?.type === "Organization" && view.membership?.role === "owner";
  }
  if (!may)
    ghFail(
      403,
      "only its owner, or an owner of the org that owns it, may adopt an agent",
    );
  const owner: Owner = {
    login: ownerLogin,
    type: a.ownerType === "Organization" ? "Organization" : "User",
    ...(a.ownerId === null ? {} : { id: a.ownerId }),
  };
  const shape = (creator: string) =>
    agentShape(c.origin, owner, {
      login: a.login,
      id: a.id,
      name: a.name,
      createdAt: a.createdAt,
      revoked: a.revokedAt !== null,
      creator,
    });
  if (a.creator?.id === me.id && a.chain.length === 1)
    return ghJson(shape(me.login));
  const to = { id: me.id, login: me.login, type: "User" as const };
  if (!(await stub.reparent(to, []))) ghFail(404, "Not Found");
  await Promise.all([
    setCreator(c.env, [a.login], me.id),
    accountStubByLogin(c.env, ownerLogin).setAgentsCreator([a.login], me.login),
  ]);
  return ghJson({ ...shape(me.login), chain: [to] });
}

async function restoreAgent(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const owner = await ownerOf(c, true);
  const login = owned(owner.login, param(c, "login"));
  const list = accountStub(c.env, owner);
  if (!(await list.ownsAgent(login))) ghFail(404, "Not Found");
  const a =
    (await accountStubByLogin(c.env, login).restore(
      by(c),
      c.subject.siteAdmin,
    )) ?? ghFail(404, "Not Found");
  if (a === "outranked")
    return ghFail(
      403,
      "A site administrator revoked this agent: only one restores it",
    );
  await Promise.all([
    list.markAgent(login, false),
    setRevoked(c.env, login, false),
  ]);
  return ghJson(
    agentShape(c.origin, owner, {
      login: a.login,
      id: a.id,
      name: a.name,
      createdAt: a.createdAt,
      revoked: false,
    }),
  );
}

/**
 * An owner caps an agent's rate limits (docs/api/rate-limits.md "Rate limits"), stored in the agent's own
 * Account DO, which checks the owner: one call for a person's agent, two for an org's (its
 * owners; a site administrator on any org). Up to the defaults: only the admin form sets more.
 */
async function setAgentLimit(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const v = await jsonBody(c);
  if (!("rate_limit" in v))
    ghFail(422, "rate_limit is required: {core, graphql} or null");
  const caps = validCaps(v.rate_limit, limitsOf(c.env), false);
  if (typeof caps === "string") ghFail(422, caps);
  // A site administrator's person form has no owner to check (the admin token has no account).
  const owner =
    c.params.org !== undefined ? (await ownerOf(c, true)).login : me(c).login;
  const r = await accountStubByLogin(
    c.env,
    owned(owner, param(c, "login")),
  ).setRateLimit(owner, caps as Exclude<typeof caps, string>);
  if (!r.ok) ghFail(404, "Not Found");
  return ghJson({
    login: (r as { login: string }).login,
    rate_limit: (r as { caps: unknown }).caps,
  });
}

/**
 * PATCH /api/v3/admin/users/:login/rate_limit {rate_limit: Caps | null}: a site administrator
 * sets any person's or agent's caps, above the defaults and on the secondary limit too. One call.
 */
async function adminSetLimit(c: V3Ctx): Promise<Response> {
  if (!c.subject.siteAdmin) ghFail(403, "site administrators only");
  csrf(c.req, c.url, c.auth!);
  const v = await jsonBody(c);
  if (!("rate_limit" in v))
    ghFail(422, "rate_limit is required: an object or null");
  const caps = validCaps(v.rate_limit, limitsOf(c.env), true);
  if (typeof caps === "string") ghFail(422, caps);
  const r = await accountStubByLogin(c.env, param(c, "login")).setRateLimit(
    null,
    caps as Exclude<typeof caps, string>,
  );
  if (!r.ok) ghFail(404, "Not Found");
  return ghJson({
    login: (r as { login: string }).login,
    rate_limit: (r as { caps: unknown }).caps,
  });
}

const wrap =
  (h: (c: V3Ctx) => Promise<Response>) =>
  async (c: V3Ctx): Promise<Response> => {
    try {
      return await h(c);
    } catch (e) {
      if (e instanceof HttpError) return ghFail(e.status, e.message, e.extra);
      throw e;
    }
  };

export const agentRoutes: Route[] = [
  {
    method: "PATCH",
    pattern: "/user",
    action: "user",
    handler: wrap(patchUser),
  },
  {
    method: "GET",
    pattern: "/user/agents",
    action: "user",
    handler: wrap(listAgents),
  },
  {
    method: "POST",
    pattern: "/user/agents",
    action: "user",
    handler: wrap(createAgent),
  },
  {
    method: "DELETE",
    pattern: "/user/agents/:login",
    action: "user",
    handler: wrap(revokeAgent),
  },
  {
    method: "POST",
    pattern: "/user/agents/:login/restore",
    action: "user",
    handler: wrap(restoreAgent),
  },
  {
    method: "PATCH",
    pattern: "/user/agents/:login",
    action: "user",
    handler: wrap(setAgentLimit),
  },
  {
    method: "PATCH",
    pattern: "/admin/users/:login/rate_limit",
    action: "user",
    handler: wrap(adminSetLimit),
  },
  {
    method: "POST",
    pattern: "/users/:login/retire",
    action: "user",
    handler: wrap(retireAgent),
  },
  {
    method: "POST",
    pattern: "/users/:login/adopt",
    action: "user",
    handler: wrap(adoptAgent),
  },
  {
    method: "GET",
    pattern: "/orgs/:org/agents",
    action: "user",
    handler: wrap(listAgents),
  },
  {
    method: "POST",
    pattern: "/orgs/:org/agents",
    action: "user",
    handler: wrap(createAgent),
  },
  {
    method: "DELETE",
    pattern: "/orgs/:org/agents/:login",
    action: "user",
    handler: wrap(revokeAgent),
  },
  {
    method: "POST",
    pattern: "/orgs/:org/agents/:login/restore",
    action: "user",
    handler: wrap(restoreAgent),
  },
  {
    method: "PATCH",
    pattern: "/orgs/:org/agents/:login",
    action: "user",
    handler: wrap(setAgentLimit),
  },
];

export type { Env };
