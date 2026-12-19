// Making people, organizations and agents over REST (program design/api.md: the gateway's legacy
// /api/principals isn't ported; these replace it):
// - `POST /api/v3/admin/users {login, name?}` and `POST /api/v3/admin/organizations {login,
//   profile_name?, admin?}`: GitHub Enterprise's site-administrator routes, onto auth's
//   POST /service/accounts with S(api, create) on the caller's seal. auth decides: a person only
//   for a site administrator, an organization for any person, who becomes its first owner.
// - `POST /api/v3/user/agents` and `POST /api/v3/orgs/:org/agents {name, display_name?, grant?}`: an
//   owned agent, made by its owner's Account object on the caller's seal, its token answered once. An
//   agent makes its own through the first, for its own owner. GitHub has no agents; these are ours.
// - `POST /api/v3/admin/users/:username/authorizations {scopes?, note?}`: GitHub Enterprise's path,
//   but only for yourself, and only with your own web session's text as the bearer (an operator's
//   script): your full-access token, made at your Account object, which checks the session. Any
//   token is refused 403, and so is an administrator for someone else. Classic scopes have no
//   equivalent: it reaches what the person does. Its text is answered once.
// - `POST /api/v3/agents/:owner/:name/revoke` and `/restore`: at the agent's Account object, on the
//   caller's seal; a restore answers a new token, once.
// - `GET` and `PUT /api/v3/agents/:owner/:name/grant`: what the agent may do at most, read and set
//   there too.
//
// Subrequests: the caller (CALLER_CALLS), then at most 5 (routes.ts has each).
import {
  createAgent,
  getGrant,
  makePlaceholder,
  replaceAgentTokens,
  reassignAgent,
  resolveAgent,
  restoreAgent,
  retireAgent,
  revokeAccount,
  setCreator,
  setGrant,
} from "@githost/auth/agents-client";
import type * as Agents from "@githost/auth/agents";
import type * as Credential from "@githost/auth/credential";
import { NONE } from "@githost/auth/budget";
import { createFullToken } from "@githost/auth/credential-client";
import { registerAccount } from "@githost/auth/service-client";
import {
  accountByLogin,
  agentsByLogins,
  namedByIds,
  reads,
} from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { simpleUser } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import { parseGrant, requireKnown, withGrant } from "@githost/rest/limits";
import { bearerOf } from "../caller/caller.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import { readableBy, readableOf } from "./limits.ts";
import { budgetOut } from "./sessions-ops.ts";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  originOf,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "validation", message });

const forbidden = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** The caller, who must have a credential: 401 for a stranger. */
async function signedIn(
  call: RestCall,
  meter = WRITE_METER,
): Promise<RestCaller & { readonly seal: string }> {
  const caller = await callerOf(call, meter);
  if (caller.seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  return { ...caller, seal: caller.seal };
}

/** A string field, or undefined when absent; 422 for any other type. */
function optionalText(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw invalid(key + " must be a string");
  return v;
}

function requiredText(body: Record<string, unknown>, key: string): string {
  const v = optionalText(body, key);
  if (v === undefined || v === "") throw invalid(key + " is required");
  return v;
}

/** auth's service scope with S(api, create) on the caller's seal. */
async function createAccess(
  call: RestCall,
  caller: RestCaller & { readonly seal: string },
) {
  return {
    AuthService: call.env.AuthService,
    token: await serviceClaim(
      call.env.SERVICE_KEYS,
      {
        callee: "auth",
        purpose: "create",
        acting: { kind: "on", seal: caller.seal },
        rid: caller.rid,
      },
      caller.now,
    ),
  };
}

/** @route POST /api/v3/admin/users */
async function postAdminUser(call: RestCall): Promise<Response> {
  const body = await bodyOf(call.request);
  const login = requiredText(body, "login");
  const name = optionalText(body, "name") ?? "";
  const caller = await signedIn(call);
  const made = await registerAccount(await createAccess(call, caller), {
    login,
    type: "User",
    name,
  });
  return json(
    simpleUser(originOf(call.env, call.url), {
      id: made.accountId,
      login: made.login,
      type: "User",
    }),
    201,
  );
}

/** @route POST /api/v3/admin/users/:username/authorizations */
async function postImpersonationToken(
  call: RestCall,
  username: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const note = optionalText(body, "note") ?? "impersonation";
  const scopes = body["scopes"];
  if (
    scopes !== undefined &&
    !(Array.isArray(scopes) && scopes.every((s) => typeof s === "string"))
  )
    throw invalid("scopes must be a list of strings");
  const caller = await signedIn(call);
  const person = await accountByLogin(reads(call.env.directory), username);
  if (person === undefined) throw notFound();
  if (person.type !== "User")
    throw invalid("only a person has a full-access token");
  if (person.id !== caller.principal?.id)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A person makes their own full-access token, signed in",
    });
  // The session's own text, as it came: a seal can't say whether a session or a token made it, so
  // auth asks for the session itself and refuses everything else.
  const made = await createFullToken(
    {
      AccountDomain: call.env.AccountDomain,
      token: bearerOf(call.request.headers.get("authorization")),
    },
    { accountId: person.id },
    { name: note, expires: { kind: "default" } },
  );
  const at = new Date(made.view.createdAt).toISOString();
  return json(
    {
      // GitHub numbers an authorization; auth names its tokens, so the id is the token's name.
      id: made.view.tokenId,
      token: made.token,
      token_last_eight: made.token.slice(-8),
      hashed_token: null,
      note,
      note_url: null,
      scopes: scopes ?? [],
      fingerprint: null,
      created_at: at,
      updated_at: at,
      expires_at:
        made.view.expiresAt === null
          ? null
          : new Date(made.view.expiresAt).toISOString(),
      user: simpleUser(originOf(call.env, call.url), {
        id: person.id,
        login: person.login,
        type: "User",
      }),
    },
    201,
  );
}

/** @route POST /api/v3/admin/organizations */
async function postAdminOrganization(call: RestCall): Promise<Response> {
  const body = await bodyOf(call.request);
  const login = requiredText(body, "login");
  const name = optionalText(body, "profile_name") ?? "";
  const admin = optionalText(body, "admin");
  const caller = await signedIn(call);
  // auth makes the caller the first owner; naming anyone else would be a promise it can't keep.
  if (
    admin !== undefined &&
    admin.toLowerCase() !== (caller.principal?.login ?? "").toLowerCase()
  )
    throw invalid("admin must be you: the caller becomes the first owner");
  const made = await registerAccount(await createAccess(call, caller), {
    login,
    type: "Organization",
    name,
  });
  return json(
    simpleUser(originOf(call.env, call.url), {
      id: made.accountId,
      login: made.login,
      type: "Organization",
    }),
    201,
  );
}

/** An owned agent as these routes answer it, with its token when one was just made. */
function agentAnswer(
  call: RestCall,
  agent: { accountId: number; login: string; name: string; revoked: boolean },
  made: Credential.TokenCreated | undefined,
) {
  return {
    ...simpleUser(originOf(call.env, call.url), {
      id: agent.accountId,
      login: agent.login,
      type: "Bot",
    }),
    name: agent.name,
    revoked: agent.revoked,
    ...(made === undefined
      ? {}
      : {
          token: made.token,
          // When it ends: with the token that gave it, or never.
          token_expires_at:
            made.view.expiresAt === null
              ? null
              : new Date(made.view.expiresAt).toISOString(),
        }),
  };
}

/** What an agent's creation takes: anything else is refused, so nothing asked for is dropped. */
const AGENT_FIELDS: readonly string[] = ["name", "display_name", "grant"];

/**
 * @route POST /api/v3/user/agents
 * @route POST /api/v3/orgs/:org/agents
 * `org` undefined: the caller's own, or, when an agent asks, its owner's: an agent's agents have
 * its owner, a person or an organization, and auth holds each to what its maker may do.
 */
async function postAgent(
  call: RestCall,
  org: string | undefined,
): Promise<Response> {
  const body = await bodyOf(call.request);
  requireKnown(body, AGENT_FIELDS, "");
  const name = requiredText(body, "name");
  const displayName = optionalText(body, "display_name") ?? null;
  const asked = parseGrant(body["grant"], Date.now());
  const caller = await signedIn(call);
  const principal = caller.principal;
  let ownerId = principal?.id ?? 0;
  if (principal?.kind === "agent") {
    if (org !== undefined)
      throw forbidden("agents make agents through POST /api/v3/user/agents");
    if (principal.owner === null)
      throw forbidden("this agent has no owner to make agents for");
    ownerId = principal.owner;
  }
  if (org !== undefined) {
    const o = await accountByLogin(reads(call.env.directory), org);
    if (o?.type !== "Organization") throw notFound();
    ownerId = o.id;
  }
  const made = await withGrant(asked, readableBy(call, caller), (given) =>
    createAgent(
      { AccountDomain: call.env.AccountDomain, token: caller.seal },
      { accountId: ownerId },
      { name, displayName, ...given },
    ),
  );
  const named = await namedByIds(reads(call.env.directory), made.chain);
  const chain = made.chain.flatMap((id) => {
    const agent = named.agents.get(id);
    const login = agent?.login ?? named.accounts.get(id)?.login;
    if (login === undefined) return [];
    return [{ login, id, type: agent === undefined ? "User" : "Bot" }];
  });
  const creator = chain[0];
  return json(
    {
      ...agentAnswer(call, made.agent, made.token),
      // Named as the list names it: its display name, null without one (rest agentShape).
      name: displayName,
      creator:
        creator === undefined ? null : { login: creator.login, id: creator.id },
      chain,
      grant:
        asked === null
          ? null
          : {
              permissions: asked.permissions,
              repositories: asked.repositories,
              refs: asked.refs,
              paths: asked.paths,
              expires_at:
                asked.expiresAt === null || asked.expiresAt === undefined
                  ? null
                  : new Date(asked.expiresAt).toISOString(),
              make_repositories: asked.makesRepos,
              models: asked.models,
              max_effort: asked.effort,
            },
      budget: budgetOut({ ...NONE, budget: asked?.budget ?? null }),
    },
    201,
  );
}

/**
 * @route POST /api/v3/orgs/:org/agents/placeholders
 * `{name, created_at?}`: a placeholder agent `org/name` for an identity from before githost (an
 * import's author), made already retired, with no token, session, grant or budget (auth decides who
 * may: an owner, or an org agent with agents: write). 201 made, 200 there already; 409 names a
 * real agent of that name, live or retired, to map to instead.
 */
async function postPlaceholder(call: RestCall, org: string): Promise<Response> {
  const body = await bodyOf(call.request);
  requireKnown(body, ["name", "created_at"], "");
  const name = requiredText(body, "name");
  const shown = optionalText(body, "created_at");
  const createdAt = shown === undefined ? null : Date.parse(shown);
  if (createdAt !== null && !Number.isFinite(createdAt))
    throw invalid("created_at: an ISO 8601 time");
  const caller = await signedIn(call);
  const o = await accountByLogin(reads(call.env.directory), org);
  if (o?.type !== "Organization") throw notFound();
  const made = await makePlaceholder(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId: o.id },
    { name, createdAt },
  );
  return json(
    {
      ...agentAnswer(call, made.agent, undefined),
      name: null,
      // githost's own: an identity from before githost, never one that acted here.
      placeholder: true,
      created: made.created,
    },
    made.created ? 201 : 200,
  );
}

/**
 * @route POST /api/v3/agents/:owner/:name/revoke
 * @route POST /api/v3/agents/:owner/:name/restore
 * @route POST /api/v3/agents/:owner/:name/token
 * `token`: one new token in place of every one the agent had, its children, roles and grant kept.
 */
async function postAgentState(
  call: RestCall,
  owner: string,
  name: string,
  act: "revoke" | "restore" | "token",
): Promise<Response> {
  const caller = await signedIn(call);
  const o = await accountByLogin(reads(call.env.directory), owner);
  if (o === undefined) throw notFound();
  const access = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  const key = await resolveAgent(access, { accountId: o.id }, name);
  const ref = { accountId: key.accountId };
  if (act === "revoke") {
    await revokeAccount(access, ref);
    return json(agentAnswer(call, { ...key, revoked: true }, undefined));
  }
  if (act === "token") {
    const replaced = await replaceAgentTokens(access, ref);
    return json(agentAnswer(call, replaced.agent, replaced.token), 201);
  }
  const restored = await restoreAgent(access, ref);
  return json(agentAnswer(call, { ...key, revoked: false }, restored.token));
}

/** An agent's grant as a body gives it, with its version; `repositories` are the ones to name. */
function grantAnswer(
  agent: Agents.Key,
  { grant, version }: Agents.GrantView,
  repositories: readonly string[],
) {
  return {
    login: agent.login,
    id: agent.accountId,
    version,
    grant:
      grant === null
        ? null
        : {
            permissions: grant.scopes,
            repositories: grant.repos === "all" ? "all" : repositories,
            refs: grant.refs,
            paths: grant.paths,
            expires_at: grant.expiresAt === null ? null : iso(grant.expiresAt),
            make_repositories: grant.makesRepos,
            models: grant.models ?? null,
            max_effort: grant.effort ?? null,
          },
    unlisted_repositories:
      grant === null || grant.repos === "all"
        ? 0
        : grant.repos.length - repositories.length,
  };
}

/** An agent by its owner's login and its name (2): 404 for either that isn't there. */
async function agentNamed(
  call: RestCall,
  seal: string,
  owner: string,
  name: string,
): Promise<Agents.Key> {
  const o = await accountByLogin(reads(call.env.directory), owner);
  if (o === undefined) throw notFound();
  return await resolveAgent(
    { AccountDomain: call.env.AccountDomain, token: seal },
    { accountId: o.id },
    name,
  );
}

/**
 * @route GET /api/v3/agents/:owner/:name/grant
 * Its repositories are named as the caller reads them: one they can't see, or that's gone, is only
 * counted, so a private repository's name never shows here.
 */
async function getAgentGrant(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const caller = await signedIn(call, READ_METER);
  const agent = await agentNamed(call, caller.seal, owner, name);
  const view = await getGrant(
    { AccountDomain: call.env.AccountDomain, token: caller.seal },
    { accountId: agent.accountId },
  );
  const ids = view.grant?.repos ?? "all";
  const read =
    ids === "all" || ids.length === 0
      ? []
      : (await readableOf(call, caller, { names: [], ids })).found;
  return json(
    grantAnswer(
      agent,
      view,
      read.map((r) => r.asked),
    ),
  );
}

const GRANT_BODY_FIELDS: readonly string[] = ["version", "grant"];

/**
 * @route PUT /api/v3/agents/:owner/:name/grant
 * `grant` null: no limit but its roles. auth decides who may, and what fits.
 */
async function putAgentGrant(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  requireKnown(body, GRANT_BODY_FIELDS, "");
  const { version } = body;
  if (typeof version !== "number")
    throw invalid("version is required: the grant's version you read");
  if (body["grant"] === undefined)
    throw invalid(
      "grant is required: {permissions, repositories, …}, or null for no limit",
    );
  const asked = parseGrant(body["grant"], Date.now());
  if (asked !== null && asked.budget !== null)
    throw invalid(
      "grant.budget_usd isn't set here: POST /api/v3/users/<agent>/budget",
    );
  const caller = await signedIn(call);
  const agent = await agentNamed(call, caller.seal, owner, name);
  const view = await withGrant(
    asked,
    readableBy(call, caller),
    async ({ grant }) =>
      await setGrant(
        { AccountDomain: call.env.AccountDomain, token: caller.seal },
        { accountId: agent.accountId },
        { grant, version },
      ),
  );
  const named = asked?.repositories ?? "all";
  return json(grantAnswer(agent, view, named === "all" ? [] : named));
}

/**
 * @route POST /api/v3/users/:agent/retire
 * End an agent for good (docs/api/accounts.md): the agent by owner/name, retired too (1), then auth's POST /retire at its Account, on the
 * caller's seal, which decides who may (its creator, its chain, its owner, an owner of the org that
 * owns it, an administrator), ends its tokens and session, and hands what it held up a page at a
 * time in its own saga. A repeat changes nothing there. 202.
 */
async function postRetire(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const reason = optionalText(body, "reason") ?? null;
  const caller = await signedIn(call);
  // Retired too: auth's retire answers a repeat as the first, changing nothing (docs/api/accounts.md).
  const login = owner + "/" + name;
  const agent = (
    await agentsByLogins(reads(call.env.directory), [login], "retired-too")
  ).get(login.toLowerCase());
  if (agent === undefined) throw notFound();
  const access = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  await retireAgent(access, { accountId: agent.id }, { reason });
  return json(
    {
      ...agentAnswer(
        call,
        {
          accountId: agent.id,
          login: agent.login,
          name: agent.name,
          revoked: true,
        },
        undefined,
      ),
      retired: true,
    },
    202,
  );
}

/**
 * @route POST /api/v3/users/:agent/reassign
 * Hand one of your agents to another of yours (docs/api/accounts.md): `{to}`, the other's login.
 * Each by its owner and its key (4), then auth's POST /tree/children/:id/reassign at the caller's
 * own Account on the caller's seal (1), which decides: both its direct reports, `to` live, the budget
 * somewhere to go. The move runs in auth's saga. 202 the two logins.
 */
async function postReassign(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const body = await bodyOf(call.request);
  const to = body["to"];
  const slash = typeof to === "string" ? to.indexOf("/") : -1;
  if (typeof to !== "string" || slash <= 0 || slash === to.length - 1)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: 'to: the agent to hand it to, by login ("owner/name")',
    });
  const caller = await signedIn(call);
  const by = caller.principal?.id;
  if (by === undefined)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only a person or an agent hands on agents it made",
    });
  const directory = reads(call.env.directory);
  const access = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  const keyOf = async (o: string, n: string) => {
    const account = await accountByLogin(directory, o);
    if (account === undefined) throw notFound();
    return await resolveAgent(access, { accountId: account.id }, n);
  };
  const [agent, other] = await Promise.all([
    keyOf(owner, name),
    keyOf(to.slice(0, slash), to.slice(slash + 1)),
  ]);
  await reassignAgent(access, { accountId: by }, agent.accountId, {
    to: other.accountId,
  });
  return json({ agent: owner + "/" + name, to }, 202);
}

/**
 * @route POST /api/v3/users/:agent/adopt
 * Adopt an agent (docs/api/accounts.md): the caller becomes its creator, heading its chain: auth's
 * PUT /creator at its Account on the caller's seal, which decides who may (its person owner or an
 * owner of the org that owns it, on a full credential) and refuses a retired one (409). Again,
 * nothing changes. 200 the agent, with `creator` and `chain` by login.
 */
async function postAdopt(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const caller = await signedIn(call);
  const directory = reads(call.env.directory);
  const o = await accountByLogin(directory, owner);
  if (o === undefined) throw notFound();
  const access = { AccountDomain: call.env.AccountDomain, token: caller.seal };
  const key = await resolveAgent(access, { accountId: o.id }, name);
  const adopted = await setCreator(
    access,
    { accountId: key.accountId },
    { creatorId: caller.principal?.id ?? 0 },
  );
  const named = await namedByIds(directory, [
    adopted.creatorId,
    ...adopted.chain,
  ]);
  const login = (id: number): string | null =>
    named.agents.get(id)?.login ?? named.accounts.get(id)?.login ?? null;
  return json({
    ...agentAnswer(call, key, undefined),
    creator: login(adopted.creatorId),
    chain: adopted.chain.map(login),
  });
}

export {
  getAgentGrant,
  putAgentGrant,
  postAdminOrganization,
  postAdminUser,
  postAgent,
  postAgentState,
  postAdopt,
  postPlaceholder,
  postReassign,
  postImpersonationToken,
  postRetire,
};
