// Fine-grained tokens over REST (the gateway's api/tokens.ts; docs/api/auth.md). GitHub has no REST
// API for these, so the paths are ours:
//
//   GET    /api/v3/user/tokens               the caller's tokens (never the secrets)
//   POST   /api/v3/user/tokens               mint one: {name, permissions, repositories, refs?, paths?, expires_at?}
//   DELETE /api/v3/user/tokens/:id           revoke it; the next request's verify sees it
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
// own); then list 2 (auth's list, the repositories' names), create 2 (the names, auth's create),
// revoke 1.
import type * as Credential from "@githost/auth/credential";
import * as CredentialClient from "@githost/auth/credential-client";
import {
  accountByLogin,
  agentsByLogins,
  reads,
  reposByIds,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { MAX_GRANT_REPOS } from "@githost/lib/claims";
import * as ReadsClient from "@githost/repo/reads";
import { onlyFields } from "@githost/rest/body";
import { serviceClaim } from "../claims/service-claims.ts";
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
  secret: string | undefined,
) {
  return {
    id: t.tokenId,
    name: t.name,
    full_access: t.full,
    permissions: t.permissions,
    repositories: names,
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
  const named = await reposByIds(reads(call.env.directory), ids);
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
        undefined,
      ),
    ),
  );
  // Every live token is listed; ended ones past auth's page are cut, and the header says so.
  if (page.more) response.headers.set("x-githost-truncated", "true");
  return response;
}

/** `repositories`: "all" when left out, else at most MAX_GRANT_REPOS `owner/name`s (422). */
function repositoriesOf(v: unknown): readonly string[] | "all" {
  if (v === undefined || v === "all") return "all";
  if (
    Array.isArray(v) &&
    v.length <= MAX_GRANT_REPOS &&
    v.every((x) => typeof x === "string" && /^[^/\s]+\/[^/\s]+$/.test(x))
  )
    return [...new Set(v.map(String))];
  throw fail(
    422,
    `repositories must be "all" or a list of at most ${String(MAX_GRANT_REPOS)} "owner/name"`,
  );
}

/** A list field auth checks itself (refs, paths): null when left out. */
function listOf(v: unknown, key: string): readonly string[] | null {
  if (v === undefined || v === null) return null;
  if (Array.isArray(v) && v.every((x) => typeof x === "string"))
    return v.map(String);
  throw fail(422, `${key} must be a list of strings`);
}

/** `permissions`: an object of read or write (auth checks the names). */
function permissionsOf(v: unknown): Record<string, "read" | "write"> {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw fail(
      422,
      'permissions must be an object, e.g. {"contents": "write"}',
    );
  const out: Record<string, "read" | "write"> = {};
  for (const k of Object.keys(v)) {
    const level: unknown = Reflect.get(v, k);
    if (level !== "read" && level !== "write")
      throw fail(422, `permission ${k} must be read or write`);
    out[k] = level;
  }
  return out;
}

/**
 * `expires_at`: an ISO 8601 time (or ms) in the future. Left out or null: never for an agent's
 * token, as main's (auth refuses never for a person's), and auth's default for a person's.
 */
function expiresOf(v: unknown, now: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  const at =
    typeof v === "number"
      ? v
      : typeof v === "string"
        ? Date.parse(v)
        : Number.NaN;
  if (!Number.isFinite(at) || at <= now)
    throw fail(422, "expires_at must be an ISO 8601 time in the future");
  return at;
}

/** The repositories' ids, as the caller reads them: one it can't see is one that isn't there. */
async function idsOf(
  call: RestCall,
  r: Resolved,
  names: readonly string[],
): Promise<number[]> {
  const claim = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "reads",
      acting: { kind: "on", seal: r.caller.seal },
      rid: r.caller.rid,
    },
    r.caller.now,
  );
  const found = await ReadsClient.readable(
    { RepoService: call.env.RepoService, token: claim },
    {
      names: names.map((n) => {
        const [owner = "", name = ""] = n.split("/");
        return { owner, name };
      }),
    },
  );
  const byAsked = new Map(
    found.found.map((f) => [f.asked.toLowerCase(), f.repo.repoId]),
  );
  const missing = names.filter((n) => !byAsked.has(n.toLowerCase()));
  if (missing.length > 0)
    throw fail(422, `No repository named ${missing.join(", ")}`);
  return names.flatMap((n) => {
    const id = byAsked.get(n.toLowerCase());
    return id === undefined ? [] : [id];
  });
}

/** What a mint takes; anything else is refused, so no limit is dropped without a word. */
const TOKEN_FIELDS = [
  "name",
  "permissions",
  "repositories",
  "refs",
  "paths",
  "expires_at",
] as const;

async function create(call: RestCall, holder: Holder): Promise<Response> {
  const b = await bodyOf(call.request);
  onlyFields(b, TOKEN_FIELDS);
  const now = Date.now();
  const name = b["name"] ?? "";
  if (typeof name !== "string") throw fail(422, "name must be text");
  const permissions = permissionsOf(b["permissions"]);
  const names = repositoriesOf(b["repositories"]);
  const refs = listOf(b["refs"], "refs");
  const paths = listOf(b["paths"], "paths");
  const expiresAt = expiresOf(b["expires_at"], now);
  const r = await resolve(call, holder, true);
  const repositories = names === "all" ? "all" : await idsOf(call, r, names);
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
      expires:
        expiresAt !== undefined
          ? { kind: "at", at: expiresAt }
          : r.agent
            ? { kind: "never" }
            : { kind: "default" },
    },
  );
  return json(tokenOut(made.view, names, made.token), 201);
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

export type { Holder };
export { tokensRoute };
