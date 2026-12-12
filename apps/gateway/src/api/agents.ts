// Agents people and orgs own, and the profile write (MODEL.md §1; docs/API.md "Agents you own"):
//   PATCH  /api/v3/user                                  {name?, bio?} → the User
//   GET    /api/v3/user/agents?per_page&after            the caller's agents, by login
//   POST   /api/v3/user/agents                           {login, name?} → 201 Agent
//   DELETE /api/v3/user/agents/:login                    revoke (sticky) → 204
//   POST   /api/v3/user/agents/:login/restore            undo a revocation → Agent
//   PATCH  /api/v3/user/agents/:login                    {rate_limit: {core?, graphql?} | null} → {login, rate_limit}
//   …and the same under /api/v3/orgs/:org/agents for the org's owners (members may list).
// An agent's tokens are /api/v3/users/:agent/tokens (api/tokens.ts), which its owner manages.
// Listing adds one Index call per page (repos_count, pushed_at).
// Subrequests per request, besides the router's authentication: at most 5 (creating an org's
// agent: the org's owner view, its list, the Registry, the agent's Account DO, the list again).
import type { AccountInfo, OwnedAgent } from "../accounts/account";
import { MAX_AGENTS } from "../accounts/account";
import { createAccount } from "../accounts/create";
import { ACCEPTANCE_ORG, invalidLogin, validLogin } from "../accounts/names";
import { accountStub, type Env } from "../env";
import { actorOf, type EventActor } from "../events/emit";
import { csrf, HttpError } from "./http";
import { ghRefusal } from "../plans/plans-refusal";
import { limitsOf, validCaps } from "../accounts/ratelimit";
import { fullUser, iso } from "./shapes";
import { ghFail, ghJson, pageResponse, paging, type Route, type V3Ctx } from "./v3";
import { registryWrite } from "../registry-client";
import { tenantStub } from "../env";
import { tenantOfLogin } from "../events/tenant-reads";

const MAX_NAME = 255;
const MAX_BIO = 160;

type Owner = { login: string; type: "User" | "Organization" };

type Stats = { repos: number; pushedAt: number | null };

function agentShape(origin: string, owner: Owner, a: OwnedAgent, st?: Stats) {
  return {
    login: a.login,
    id: a.id,
    type: "Bot",
    name: a.name || null,
    agent_owner: { login: owner.login, type: owner.type },
    created_at: iso(a.createdAt),
    revoked: a.revoked,
    html_url: `${origin}/${encodeURIComponent(a.login)}`,
    // Lists only: what it reaches and when it last pushed, from the index.
    ...(st ? { repos_count: st.repos, pushed_at: iso(st.pushedAt) } : {}),
  };
}

/** Writes refuse fine-grained tokens (they act for repositories, not for the account). */
function fullCredential(c: V3Ctx): void {
  csrf(c.req, c.url, c.auth!);
  if (c.subject.token) ghFail(403, "fine-grained tokens can't manage the account; use a session or a full-access token");
}

async function jsonBody(c: V3Ctx): Promise<Record<string, unknown>> {
  try {
    const v = await c.req.json();
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : ghFail(400, "Problems parsing JSON");
  } catch {
    return ghFail(400, "Problems parsing JSON");
  }
}

/** The caller as an owner of agents: a person (the administrator token has no account). */
function me(c: V3Ctx): AccountInfo {
  const a = c.auth?.account ?? null;
  if (!a) return ghFail(422, "the administrator token has no account of its own");
  return a;
}

const by = (c: V3Ctx): EventActor => actorOf(c.actor.name, c.actor.kind, c.subject.id);

// ---- profile ----

async function patchUser(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const a = me(c);
  const v = await jsonBody(c);
  const p: { name?: string; bio?: string } = {};
  for (const [k, max] of [["name", MAX_NAME], ["bio", MAX_BIO]] as const) {
    const x = v[k];
    if (x === undefined) continue;
    if (x !== null && typeof x !== "string") ghFail(422, `${k} must be a string`);
    const s = ((x as string | null) ?? "").trim();
    if (s.length > max) ghFail(422, `${k} is at most ${max} characters`);
    p[k] = s;
  }
  const out = (await accountStub(c.env, a.login).setProfile(p)) ?? ghFail(404, "Not Found");
  return ghJson(
    fullUser(c.origin, { id: out.id, login: out.login, type: out.type === "Bot" ? "Bot" : "User", siteAdmin: out.siteAdmin, owner: out.owner, name: out.name || null, bio: out.bio || null, createdAt: out.createdAt }),
  );
}

// ---- agents ----

/** The owner a request's path names, and whether the caller may change its agents. */
async function ownerOf(c: V3Ctx, write: boolean): Promise<Owner> {
  const org = c.params.org;
  if (org === undefined) {
    const a = me(c);
    if (a.type !== "User") ghFail(403, "only people own agents");
    return { login: a.login, type: "User" };
  }
  if (org.toLowerCase() === ACCEPTANCE_ORG && !c.subject.siteAdmin) ghFail(404, "Not Found");
  const view = await accountStub(c.env, org).ownerView(c.subject.login || null);
  if (!view || view.type !== "Organization") ghFail(404, "Not Found");
  const role = view!.membership?.role ?? null;
  if (!c.subject.siteAdmin) {
    if (!role) ghFail(404, "Not Found");
    if (write && role !== "owner") ghFail(403, "organization owners only");
  }
  return { login: view!.login, type: "Organization" };
}

async function listAgents(c: V3Ctx): Promise<Response> {
  const owner = await ownerOf(c, false);
  const pg = paging(c.url);
  const after = c.url.searchParams.get("after") ?? "";
  const skip = after ? 0 : (pg.page - 1) * pg.perPage;
  if (skip >= MAX_AGENTS) return pageResponse(c, pg, [], false);
  const rows = await accountStub(c.env, owner.login).agents(after, pg.perPage + 1, skip);
  const page = rows.slice(0, pg.perPage);
  const more = rows.length > pg.perPage;
  // What each can reach and when it last pushed: one call to the owner's tenant (every agent of
  // one owner lives there), after its id from the directory for an org (a person's is the caller's).
  const t = page.length ? (c.params.org === undefined ? c.subject.id : await tenantOfLogin(c.env, owner.login)) : null;
  const stats: Record<string, Stats> = t ? await tenantStub(c.env, t).agentStats(page.map((a) => ({ login: a.login, id: a.id }))) : {};
  const res = pageResponse(c, pg, page.map((a) => agentShape(c.origin, owner, a, stats[a.login] ?? { repos: 0, pushedAt: null })), more);
  // `next` continues after the page's last login, so every page costs one bounded call.
  const link = res.headers.get("link");
  if (more && link && page.length)
    res.headers.set(
      "link",
      link.replace(/<([^>]*)>; rel="next"/, (_m, u: string) => {
        const n = new URL(u);
        n.searchParams.set("after", page[page.length - 1].login);
        n.searchParams.delete("page");
        return `<${n.href}>; rel="next"`;
      }),
    );
  return res;
}

async function createAgent(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const owner = await ownerOf(c, true);
  const v = await jsonBody(c);
  const login = typeof v.login === "string" ? v.login.trim() : "";
  if (!validLogin(login)) ghFail(422, invalidLogin("invalid login", login));
  const name = v.name === undefined || v.name === null ? "" : typeof v.name === "string" ? v.name.trim().slice(0, MAX_NAME) : ghFail(422, "name must be a string");
  const list = accountStub(c.env, owner.login);
  // Reserve the place first, so a full list never leaves an agent nobody lists.
  const r = await list.addAgent(login);
  if (r === "full") ghFail(422, `an owner has at most ${MAX_AGENTS} agents`);
  if (r === "exists") ghFail(422, "login taken");
  if (typeof r === "object") {
    // The owner's plan allows no more agents (src/plans).
    const g = ghRefusal(r, c.origin);
    ghFail(403, g.message, g.extra);
  }
  const id = await createAccount(c.env, { login, type: "Bot", owner: owner.login, name });
  if (id === null) {
    await list.dropAgent(login);
    ghFail(422, "login taken");
  }
  await list.agentMade(login, id!, name);
  return ghJson(agentShape(c.origin, owner, { login, id: id!, name, createdAt: Date.now(), revoked: false }), 201);
}

async function revokeAgent(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const owner = await ownerOf(c, true);
  const login = c.params.login;
  const list = accountStub(c.env, owner.login);
  if (!(await list.ownsAgent(login))) ghFail(404, "Not Found");
  // The security-critical step first: the agent's credentials end before any list says so.
  await accountStub(c.env, login).revokeAll(by(c));
  await Promise.all([list.markAgent(login, true), registryWrite(c.env, (r) => r.setRevoked(login, true))]);
  return new Response(null, { status: 204 });
}

async function restoreAgent(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const owner = await ownerOf(c, true);
  const login = c.params.login;
  const list = accountStub(c.env, owner.login);
  if (!(await list.ownsAgent(login))) ghFail(404, "Not Found");
  const a = (await accountStub(c.env, login).restore(by(c))) ?? ghFail(404, "Not Found");
  await Promise.all([list.markAgent(login, false), registryWrite(c.env, (r) => r.setRevoked(login, false))]);
  return ghJson(agentShape(c.origin, owner, { login: a.login, id: a.id, name: a.name, createdAt: a.createdAt, revoked: false }));
}

/**
 * An owner caps an agent's rate limits (docs/API.md "Rate limits"), stored in the agent's own
 * Account DO, which checks the owner: one call for a person's agent, two for an org's (its
 * owners; a site administrator on any org). Up to the defaults: only the admin form sets more.
 */
async function setAgentLimit(c: V3Ctx): Promise<Response> {
  fullCredential(c);
  const v = await jsonBody(c);
  if (!("rate_limit" in v)) ghFail(422, "rate_limit is required: {core, graphql} or null");
  const caps = validCaps(v.rate_limit, limitsOf(c.env), false);
  if (typeof caps === "string") ghFail(422, caps);
  // A site administrator's person form has no owner to check (the admin token has no account).
  const owner = c.params.org !== undefined ? (await ownerOf(c, true)).login : me(c).login;
  const r = await accountStub(c.env, c.params.login).setRateLimit(owner, caps as Exclude<typeof caps, string>);
  if (!r.ok) ghFail(404, "Not Found");
  return ghJson({ login: (r as { login: string }).login, rate_limit: (r as { caps: unknown }).caps });
}

/**
 * PATCH /api/v3/admin/users/:login/rate_limit {rate_limit: Caps | null}: a site administrator
 * sets any person's or agent's caps, above the defaults and on the secondary limit too. One call.
 */
async function adminSetLimit(c: V3Ctx): Promise<Response> {
  if (!c.subject.siteAdmin) ghFail(403, "site administrators only");
  csrf(c.req, c.url, c.auth!);
  const v = await jsonBody(c);
  if (!("rate_limit" in v)) ghFail(422, "rate_limit is required: an object or null");
  const caps = validCaps(v.rate_limit, limitsOf(c.env), true);
  if (typeof caps === "string") ghFail(422, caps);
  const r = await accountStub(c.env, c.params.login).setRateLimit(null, caps as Exclude<typeof caps, string>);
  if (!r.ok) ghFail(404, "Not Found");
  return ghJson({ login: (r as { login: string }).login, rate_limit: (r as { caps: unknown }).caps });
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
  { method: "PATCH", pattern: "/user", action: "user", handler: wrap(patchUser) },
  { method: "GET", pattern: "/user/agents", action: "user", handler: wrap(listAgents) },
  { method: "POST", pattern: "/user/agents", action: "user", handler: wrap(createAgent) },
  { method: "DELETE", pattern: "/user/agents/:login", action: "user", handler: wrap(revokeAgent) },
  { method: "POST", pattern: "/user/agents/:login/restore", action: "user", handler: wrap(restoreAgent) },
  { method: "PATCH", pattern: "/user/agents/:login", action: "user", handler: wrap(setAgentLimit) },
  { method: "PATCH", pattern: "/admin/users/:login/rate_limit", action: "user", handler: wrap(adminSetLimit) },
  { method: "GET", pattern: "/orgs/:org/agents", action: "user", handler: wrap(listAgents) },
  { method: "POST", pattern: "/orgs/:org/agents", action: "user", handler: wrap(createAgent) },
  { method: "DELETE", pattern: "/orgs/:org/agents/:login", action: "user", handler: wrap(revokeAgent) },
  { method: "POST", pattern: "/orgs/:org/agents/:login/restore", action: "user", handler: wrap(restoreAgent) },
  { method: "PATCH", pattern: "/orgs/:org/agents/:login", action: "user", handler: wrap(setAgentLimit) },
];

export type { Env };
