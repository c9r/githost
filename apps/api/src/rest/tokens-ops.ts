// Fine-grained tokens over REST (the gateway's api/tokens.ts; docs/api/auth.md). GitHub has no REST
// API for these, so the paths are ours:
//
//   GET    /api/v3/user/tokens               the caller's tokens (never the secrets)
//   POST   /api/v3/user/tokens               mint one: {name, permissions, repositories, organization?, refs?,
//                                            paths?, expires_at?}; a person's only from a session they signed in to
//   DELETE /api/v3/user/tokens/:id           revoke it; the next request's verify sees it
//   GET    /api/v3/user/tokens/:id/agents    the agents it made, issued a token for or changed the grant of, revoked or not
//   GET    /api/v3/user/tokens/:id/runners   the runners it registered, removed since or not
//   …      /api/v3/users/:login/tokens[/:id] the same for another account: an agent by its owner,
//                                            its chain, or an owner of the org that owns it
//
// Thin routes over auth's credential aspect at the account, on the caller's seal, as Settings →
// Tokens is (apps/web/src/lib/account/tokens.ts): auth decides who may (a full credential, never a
// session token; the account itself, its owner or chain, an administrator) and checks the body.
// auth names repositories by id: a token's names are read as the caller reads them (repo's
// readable, one call), so a repository the caller can't see is refused as one that isn't there; a
// listing names them from the directory (one batch).
//
// Subrequests, past the caller's (CALLER_CALLS): the account by login (1, none for the caller's
// own); then list 3 (auth's list, the repositories' and the organizations' names), create 3 (the
// repositories, the organization, auth's create), revoke 1, its agents or runners 2 (auth's page, the names).
import type * as Credential from "@githost/auth/credential";
import * as CredentialClient from "@githost/auth/credential-client";
import {
  accountByLogin,
  accountsByIds,
  agentsByLogins,
  namedByIds,
  reads,
  reposByIds,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { onlyFields } from "@githost/rest/body";
import { idsOf, parseLimits } from "@githost/rest/limits";
import { readableBy } from "./limits.ts";
import { json } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  type RestCall,
  type RestCaller,
} from "./rest-ops.ts";

const fail = (status: number, message: string): HttpError =>
  new HttpError({
    status,
    type: status === 404 ? "not-found" : "invalid",
    message,
  });

const iso = (ms: number | null): string | null =>
  ms === null ? null : new Date(ms).toISOString();

/** Whose tokens: the caller's own, or another account's by login (`owner/name` for an agent). */
type Holder =
  | { readonly kind: "self" }
  | { readonly kind: "login"; readonly login: string };

interface Resolved {
  readonly caller: RestCaller & { readonly seal: string };
  readonly accountId: number;
  /** The account is an agent: its token may never expire. */
  readonly agent: boolean;
}

async function resolve(
  call: RestCall,
  holder: Holder,
  write: boolean,
): Promise<Resolved> {
  const caller = await callerOf(call, write ? WRITE_METER : READ_METER);
  const seal = caller.seal;
  if (seal === undefined || caller.principal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Requires authentication",
    });
  const signed = { ...caller, seal };
  if (holder.kind === "self")
    return {
      caller: signed,
      accountId: caller.principal.id,
      agent: caller.principal.kind === "agent",
    };
  const directory = reads(call.env.directory);
  const id = holder.login.includes("/")
    ? [...(await agentsByLogins(directory, [holder.login])).values()][0]?.id
    : await accountByLogin(directory, holder.login).then((a) =>
        a === undefined || a.type === "Organization" ? undefined : a.id,
      );
  if (id === undefined) throw fail(404, "Not Found");
  return { caller: signed, accountId: id, agent: holder.login.includes("/") };
}

const access = (call: RestCall, r: Resolved) => ({
  AccountDomain: call.env.AccountDomain,
  token: r.caller.seal,
});

/** A token in main's shape (tokens.ts tokenJson): its repositories by name. */
function tokenOut(
  t: Credential.View,
  names: readonly string[] | "all",
  org: string | null,
  secret: string | undefined,
) {
  return {
    id: t.tokenId,
    name: t.name,
    full_access: t.full,
    permissions: t.permissions,
    repositories: names,
    organization:
      org === null ? null : { login: org, permissions: { agents: "write" } },
    refs: t.refs,
    paths: t.paths,
    expires_at: iso(t.expiresAt),
    last_used_at: iso(t.lastUsedAt),
    revoked_at: iso(t.revokedAt),
    created_at: iso(t.createdAt),
    ...(secret === undefined ? {} : { token: secret }),
  };
}

async function list(call: RestCall, holder: Holder): Promise<Response> {
  const r = await resolve(call, holder, false);
  const page = await CredentialClient.listTokens(access(call, r), {
    accountId: r.accountId,
  });
  const ids = [
    ...new Set(
      page.tokens.flatMap((t) =>
        t.repositories === "all" ? [] : t.repositories,
      ),
    ),
  ];
  // A deleted repository the directory no longer names drops out of the list.
  const directory = reads(call.env.directory);
  const orgIds = page.tokens.flatMap((t) =>
    t.agentsOrg === null ? [] : [t.agentsOrg],
  );
  const [named, orgs] = await Promise.all([
    reposByIds(directory, ids),
    accountsByIds(directory, orgIds),
  ]);
  const response = json(
    page.tokens.map((t) =>
      tokenOut(
        t,
        t.repositories === "all"
          ? "all"
          : t.repositories.flatMap((id) => {
              const repo = named.get(id);
              return repo === undefined ? [] : [`${repo.owner}/${repo.name}`];
            }),
        t.agentsOrg === null ? null : (orgs.get(t.agentsOrg)?.login ?? "ghost"),
        undefined,
      ),
    ),
  );
  // Every live token is listed; ended ones past auth's page are cut, and the header says so.
  if (page.more) response.headers.set("x-githost-truncated", "true");
  return response;
}

/**
 * `organization`: `{login, permissions: {agents: "write"}}`, the one organization whose agents the
 * token manages; null when left out.
 */
function organizationOf(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const login: unknown = typeof v === "object" ? Reflect.get(v, "login") : null;
  const permissions: unknown =
    typeof v === "object" ? Reflect.get(v, "permissions") : null;
  if (
    typeof login !== "string" ||
    login === "" ||
    typeof permissions !== "object" ||
    permissions === null ||
    Object.keys(permissions).length !== 1 ||
    Reflect.get(permissions, "agents") !== "write"
  )
    throw fail(
      422,
      'organization must be {"login", "permissions": {"agents": "write"}}',
    );
  return login;
}

/** What a mint takes; anything else is refused, so no limit is dropped without a word. */
const TOKEN_FIELDS = [
  "name",
  "permissions",
  "repositories",
  "refs",
  "paths",
  "expires_at",
  "organization",
] as const;

async function create(call: RestCall, holder: Holder): Promise<Response> {
  const b = await bodyOf(call.request);
  onlyFields(b, TOKEN_FIELDS);
  const now = Date.now();
  const name = b["name"] ?? "";
  if (typeof name !== "string") throw fail(422, "name must be text");
  const {
    permissions,
    repositories: names,
    refs,
    paths,
    expiresAt,
  } = parseLimits(b, now);
  const login = organizationOf(b["organization"]);
  const r = await resolve(call, holder, true);
  const repositories =
    names === "all" ? "all" : await idsOf(names, readableBy(call, r.caller));
  const org =
    login === null
      ? undefined
      : await accountByLogin(reads(call.env.directory), login);
  if (login !== null && org?.type !== "Organization")
    throw fail(422, `No organization named ${login}`);
  const made = await CredentialClient.createToken(
    access(call, r),
    { accountId: r.accountId },
    {
      name,
      full: false,
      permissions,
      repositories,
      refs,
      paths,
      agentsOrg: org?.id ?? null,
      expires:
        expiresAt === undefined
          ? { kind: r.agent ? "never" : "default" }
          : expiresAt === null
            ? { kind: "never" }
            : { kind: "at", at: expiresAt },
    },
  );
  return json(tokenOut(made.view, names, org?.login ?? null, made.token), 201);
}

async function revoke(
  call: RestCall,
  holder: Holder,
  id: string,
): Promise<Response> {
  const r = await resolve(call, holder, true);
  await CredentialClient.revokeToken(
    access(call, r),
    { accountId: r.accountId },
    id,
  );
  return new Response(null, { status: 204 });
}

/**
 * `id` undefined: the list.
 *
 * @route GET /api/v3/user/tokens
 * @route POST /api/v3/user/tokens
 * @route DELETE /api/v3/user/tokens/:token_id
 * @route GET /api/v3/users/:login/tokens
 * @route POST /api/v3/users/:login/tokens
 * @route DELETE /api/v3/users/:login/tokens/:token_id
 */
async function tokensRoute(
  call: RestCall,
  holder: Holder,
  id: string | undefined,
): Promise<Response> {
  const m = call.request.method;
  if (id === undefined) {
    if (m === "GET") return await list(call, holder);
    if (m === "POST") return await create(call, holder);
  } else if (m === "DELETE") return await revoke(call, holder, id);
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });
}

/** A whole number in the query, or null when left out; 422 otherwise. */
function countOf(call: RestCall, key: string): number | null {
  const text = new URL(call.request.url).searchParams.get(key);
  if (text === null) return null;
  const n = Number(text);
  if (text === "" || !Number.isSafeInteger(n) || n < 0)
    throw fail(422, `${key} must be a whole number`);
  return n;
}

/**
 * @route GET /api/v3/user/tokens/:token_id/agents
 * The agents the caller's token made, issued a token for or changed the grant of, by id, `?after=&limit=` (100 at most):
 * what to look at once it has leaked. An agent the directory no longer names keeps its id.
 */
async function getTokenAgents(call: RestCall, id: string): Promise<Response> {
  const after = countOf(call, "after");
  const limit = countOf(call, "limit");
  const r = await resolve(call, { kind: "self" }, false);
  const page = await CredentialClient.listTokenAgents(
    access(call, r),
    { accountId: r.accountId },
    id,
    { after, limit },
  );
  const { agents } = await namedByIds(
    reads(call.env.directory),
    page.agents.map((a) => a.agentId),
  );
  return json({
    agents: page.agents.map((a) => {
      const named = agents.get(a.agentId);
      return {
        login: named === undefined ? null : `${named.owner}/${named.name}`,
        id: a.agentId,
        at: iso(a.at),
      };
    }),
    next: page.next,
  });
}

/**
 * @route GET /api/v3/user/tokens/:token_id/runners
 * The runners the caller's token registered, for them or an organization, by id, `?after=&limit=`
 * (100 at most), removed since or not: each still answers to whoever holds its credential.
 */
async function getTokenRunners(call: RestCall, id: string): Promise<Response> {
  const limit = countOf(call, "limit");
  const r = await resolve(call, { kind: "self" }, false);
  const page = await CredentialClient.listTokenRunners(
    access(call, r),
    { accountId: r.accountId },
    id,
    { after: new URL(call.request.url).searchParams.get("after"), limit },
  );
  const owners = await accountsByIds(reads(call.env.directory), [
    ...new Set(page.runners.map((x) => x.ownerId)),
  ]);
  return json({
    runners: page.runners.map((x) => ({
      id: x.runnerId,
      name: x.name,
      owner: owners.get(x.ownerId)?.login ?? null,
      at: iso(x.at),
    })),
    next: page.next,
  });
}

export type { Holder };
export { getTokenAgents, getTokenRunners, tokensRoute };
