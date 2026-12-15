// Fine-grained tokens (MODEL.md §3). GitHub has no REST API for these, so the paths are ours:
//   GET    /api/v3/user/tokens                 the caller's tokens (never the secrets)
//   POST   /api/v3/user/tokens                 mint one: {name, permissions, repositories, refs?, paths?, expires_at?}
//   DELETE /api/v3/user/tokens/:id             revoke (immediate: the next request's verify sees it)
//   …      /api/v3/users/:login/tokens[/:id]   the same, for a Bot, by its owner (or an org owner
//                                              of the org that owns it, or a site admin)
// Managing tokens needs a full credential (a session or full-access token): a fine-grained
// token can't mint or see others.
import type { TokenRow } from "../accounts/account";
import { MAX_GRANT_REFS, MAX_GRANT_REPOS } from "../accounts/grant";
import { DEFAULT_TOKEN_MS, MAX_TOKEN_MS } from "../accounts/tokens";
import { TOKEN_PERMISSIONS } from "../auth/actions";
import { parsePaths } from "../auth/paths";
import type { Authenticated } from "../auth/authorize";
import { type Env, json, accountStubByLogin } from "../env";
import { body, fail, optStr, patterns } from "./http";

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

export function tokenJson(t: TokenRow, secret?: string) {
  return {
    id: t.id,
    name: t.name,
    full_access: t.full,
    permissions: t.permissions,
    repositories: t.repositories,
    refs: t.refs,
    paths: t.paths,
    expires_at: iso(t.expiresAt),
    last_used_at: iso(t.lastUsedAt),
    revoked_at: iso(t.revokedAt),
    created_at: iso(t.createdAt),
    ...(secret === undefined ? {} : { token: secret }),
  };
}

/** A token's `paths` (auth/paths.ts): null (every path) when absent; 422 when malformed. */
function pathsOf(v: unknown): string[] | null {
  if (v === undefined || v === null) return null;
  const p = parsePaths(v, "paths");
  return typeof p === "string" ? fail(422, p) : p;
}

function permissions(v: unknown): Record<string, "read" | "write"> {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return fail(
      422,
      'permissions must be an object, e.g. {"contents": "write"}',
    );
  const out: Record<string, "read" | "write"> = {};
  for (const [k, lvl] of Object.entries(v as Record<string, unknown>)) {
    if (!(TOKEN_PERMISSIONS as readonly string[]).includes(k))
      fail(
        422,
        `unknown permission ${k}; one of ${TOKEN_PERMISSIONS.join(", ")}`,
      );
    if (lvl !== "read" && lvl !== "write")
      fail(422, `permission ${k} must be read or write`);
    out[k] = lvl as "read" | "write";
  }
  return out;
}

/** Whether `text` has a control character (below U+0020, or DEL), which git refuses in a ref too. */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) < 0x20 || text.charCodeAt(i) === 0x7f) return true;
  return false;
}

/**
 * A token's `refs`: null (every ref) when absent. At most MAX_GRANT_REFS, as a grant's, each at
 * most MAX_PATTERN bytes of UTF-8 (patterns() refuses longer) and text with no control character: a token
 * carries its narrowing in every claims seal (auth/claims.ts), whose MAX_SEAL_BYTES assumes all
 * three and which refuses a token over them rather than cutting it, so a token that couldn't mint
 * a seal is never made.
 */
function refsOf(v: unknown): string[] | null {
  if (v === undefined || v === null) return null;
  const r = patterns(v, "refs");
  if (r.length > MAX_GRANT_REFS)
    return fail(
      422,
      `refs must be a list of at most ${MAX_GRANT_REFS} ref patterns`,
    );
  // Git refuses control characters in a ref name, and half a surrogate pair isn't text: JSON
  // would carry either as a 6-byte escape, past the seal's bound per byte.
  for (const ref of r)
    if (/\p{Cs}/u.test(ref) || hasControl(ref))
      fail(
        422,
        `refs: ${JSON.stringify(ref)} has a control character or isn't text`,
      );
  return r;
}

function repositories(v: unknown): string[] | "all" {
  if (v === undefined || v === "all") return "all";
  if (
    !Array.isArray(v) ||
    v.length > MAX_GRANT_REPOS ||
    !v.every((x) => typeof x === "string" && /^[^/\s]+\/[^/\s]+$/.test(x))
  )
    return fail(
      422,
      `repositories must be "all" or a list of at most ${MAX_GRANT_REPOS} "owner/name"`,
    );
  return v as string[];
}

/** `parts`: the path after `/api/v3/`. Null if it isn't a token path. */
export async function tokenRoutes(
  req: Request,
  env: Env,
  auth: Authenticated,
  parts: string[],
): Promise<Response | null> {
  let login: string;
  let rest: string[];
  if (parts[0] === "user" && parts[1] === "tokens") {
    rest = parts.slice(2);
    if (auth.account === null)
      return fail(
        auth.subject.siteAdmin ? 422 : 401,
        auth.subject.siteAdmin
          ? "the administrator token has no tokens of its own"
          : "requires authentication",
      );
    login = auth.account.login;
    // The router matched `:login`, which is never empty.
  } else if (
    parts[0] === "users" &&
    parts[1] !== undefined &&
    parts[2] === "tokens"
  ) {
    rest = parts.slice(3);
    login = parts[1];
  } else return null;
  if (auth.principal === null) fail(401, "requires authentication");
  if (auth.subject.token !== null)
    fail(
      403,
      "fine-grained tokens can't manage tokens; use a session or a full-access token",
    );
  // A session's token lives as long as the session: a token it made would outlive it.
  if (auth.actor.session !== undefined)
    fail(403, "a session token can't manage tokens");
  const stub = accountStubByLogin(env, login);
  const target =
    auth.account !== null &&
    auth.account.login.toLowerCase() === login.toLowerCase()
      ? auth.account
      : await stub.profile();
  if (target === null || target.type === "Organization")
    return fail(404, "not found");
  const self = auth.account?.login.toLowerCase() === target.login.toLowerCase();
  if (!self && !auth.subject.siteAdmin) {
    // A Bot's owner manages it; for an org-owned Bot, the org's owners do.
    const owner = target.type === "Bot" ? target.owner : null;
    let ok =
      owner !== null &&
      owner.toLowerCase() === auth.subject.login.toLowerCase();
    // V2: so do its ancestors (an agent that made it, and up), by id: a lead mints its worker's
    // token. A person among them only while still a member of the owning org, asked in the same
    // call as its ownership: one removed mints nothing for the agents they made there.
    const link =
      target.type === "Bot"
        ? target.chain.find((l) => l.id === auth.subject.id)
        : undefined;
    if (!ok && link?.type === "Bot") ok = true;
    if (!ok && owner !== null) {
      const membership =
        (await accountStubByLogin(env, owner).ownerView(auth.subject.login))
          ?.membership ?? null;
      ok =
        membership?.role === "owner" ||
        (link !== undefined && membership !== null);
    }
    if (!ok) fail(404, "not found");
  }
  const m = req.method;
  if (rest.length === 0 && m === "GET") {
    // Every live token is listed; ended ones past the cap are cut, and the header says so.
    const { rows, more } = await stub.listTokens();
    const res = json(rows.map((t) => tokenJson(t)));
    if (more) res.headers.set("x-githost-truncated", "true");
    return res;
  }
  if (rest.length === 0 && m === "POST") {
    // Revocation is sticky: an owner restores the agent first (POST …/agents/:login/restore).
    if (target.revokedAt !== null) fail(409, "agent revoked");
    const v = await body(req);
    const now = Date.now();
    let expiresAt: number | null;
    if (v.expires_at === null && target.type === "Bot") expiresAt = null;
    else if (v.expires_at === undefined || v.expires_at === null)
      expiresAt = target.type === "Bot" ? null : now + DEFAULT_TOKEN_MS;
    else {
      expiresAt = Date.parse(
        typeof v.expires_at === "string" || typeof v.expires_at === "number"
          ? String(v.expires_at)
          : "",
      );
      if (!Number.isFinite(expiresAt) || expiresAt <= now)
        fail(422, "expires_at must be an ISO 8601 time in the future");
    }
    if (expiresAt !== null && expiresAt > now + MAX_TOKEN_MS)
      fail(422, "a token lives at most a year");
    const out = await stub.createPersonalToken({
      name: optStr(v.name, "name", 200) ?? "",
      full: false,
      permissions: permissions(v.permissions),
      repositories: repositories(v.repositories),
      refs: refsOf(v.refs),
      paths: pathsOf(v.paths),
      expiresAt,
    });
    if (out === null) return fail(404, "not found");
    if ("refused" in out) return fail(422, out.refused);
    return json(tokenJson(out.row, out.token), 201);
  }
  const [tokenId] = rest;
  if (rest.length === 1 && tokenId !== undefined && m === "DELETE") {
    return (await stub.revokeToken(tokenId))
      ? new Response(null, { status: 204 })
      : fail(404, "no such token");
  }
  return fail(404, "not found");
}
