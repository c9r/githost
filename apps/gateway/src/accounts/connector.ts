// The owner's connector (program projects/platform/notebooks/mcp.md): the grants, codes and tokens
// githost issues as its own OAuth authorization server for /mcp, kept in the owner's Account DO
// (migrations/account/0009-connectors.sql). Plain functions over the DO's SQL, each given `now`, so
// the time rules (code and token lifetimes, the refresh grace, the idle and absolute limits) are
// tested directly. Secrets are minted and hashed before (freshPair, s256), so every function here is
// synchronous and the Account DO runs each in one transaction: two refreshes of one token can't
// both see it unused.

import type { SqlStorage } from "@cloudflare/workers-types";
import { mintToken } from "./tokens";

/** An access token's life. */
export const ACCESS_MS = 3600_000;
/** A code's life: the redirect back and one exchange. */
export const CODE_MS = 60_000;
/** A grant unused this long ends. */
export const IDLE_MS = 30 * 86_400_000;
/** A grant ends this long after it was granted, however it's used. */
export const GRANT_MS = 365 * 86_400_000;
/**
 * How long after a refresh the token it replaced may be used once more (a client whose response
 * was lost in transit). A retry comes within seconds; every second of grace is a second a stolen
 * token works.
 */
export const REFRESH_GRACE_MS = 60_000;

/** What a code is bound to, from the consent the owner gave. */
export interface CodeRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  scope: string;
  /** The PKCE S256 challenge. */
  challenge: string;
}

/** A pair of tokens as the token endpoint answers them. */
export interface TokenPair {
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
}

/** Why a code or refresh token was refused, as OAuth's error codes. */
export type OAuthRefusal = {
  error: "invalid_grant" | "invalid_target";
  why: string;
};

/** A connection as Settings → Connections lists it. */
export interface Connection {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  resource: string;
  scope: string;
  created_at: number;
  last_used_at: number;
  ends_at: number;
}

/** A grant a live access token stands on. */
export interface Standing {
  grantId: string;
  clientId: string;
  clientName: string;
  resource: string;
}

type GrantRow = {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  resource: string;
  scope: string;
  created_at: number;
  ends_at: number;
  last_used_at: number;
  revoked_at: number | null;
};
type CodeRow = {
  hash: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  resource: string;
  scope: string;
  challenge: string;
  expires_at: number;
  grant_id: string | null;
};
type TokenRow = {
  hash: string;
  grant_id: string;
  kind: "access" | "refresh";
  pair: string;
  expires_at: number | null;
  rotated_at: number | null;
  successor: string | null;
  grace_used: number;
  revoked_at: number | null;
};

/** A token's SHA-256 hex (env.ts sha256Hex, passed in so this module stays free of the Env). */
export type Hasher = (s: string) => Promise<string>;

/** A pair minted ahead, with the hashes that are all githost keeps. */
export interface Fresh {
  access: string;
  refresh: string;
  accessHash: string;
  refreshHash: string;
}

/** Mint the next access and refresh tokens for `login`. */
export async function freshPair(login: string, hash: Hasher): Promise<Fresh> {
  const access = mintToken("u", login);
  const refresh = mintToken("r", login);
  return {
    access,
    refresh,
    accessHash: await hash(access),
    refreshHash: await hash(refresh),
  };
}

const grantOf = (sql: SqlStorage, id: string): GrantRow | undefined =>
  sql
    .exec<GrantRow>("SELECT * FROM connector_grants WHERE id = ?", id)
    .toArray()[0];

/** The grant still stands at `now`: not revoked, used within IDLE_MS, and before its end. */
const stands = (g: GrantRow, now: number): boolean =>
  g.revoked_at === null && now < g.ends_at && now - g.last_used_at < IDLE_MS;

/** `stands` as SQL, for the two binds `now, now - IDLE_MS`. */
const STANDS_SQL = "revoked_at IS NULL AND ends_at > ? AND last_used_at > ?";

/**
 * Most connections an account holds at once. Settings → Connections lists them all, so a new
 * connection past this is refused, saying so, rather than listed past a cut.
 */
export const MAX_CONNECTIONS = 100;

/** End a grant and every token it issued. */
export function revokeGrant(sql: SqlStorage, id: string, now: number): boolean {
  const changed = sql.exec(
    "UPDATE connector_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    now,
    id,
  ).rowsWritten;
  sql.exec(
    "UPDATE connector_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL",
    now,
    id,
  );
  return changed > 0;
}

/** End every grant (the account revoked, or signed out everywhere). */
export function revokeAllGrants(sql: SqlStorage, now: number): void {
  sql.exec(
    "UPDATE connector_grants SET revoked_at = ? WHERE revoked_at IS NULL",
    now,
  );
  sql.exec(
    "UPDATE connector_tokens SET revoked_at = ? WHERE revoked_at IS NULL",
    now,
  );
}

/** Keep a new code (minted by the caller; only its hash is kept) for what the owner consented to. */
export function issueCode(
  sql: SqlStorage,
  codeHash: string,
  r: CodeRequest,
  now: number,
): void {
  // Codes that ended are of no use: drop them as new ones come (a replay of one is refused as unknown).
  sql.exec(
    "DELETE FROM connector_codes WHERE expires_at < ? AND grant_id IS NULL",
    now - CODE_MS,
  );
  sql.exec(
    "INSERT INTO connector_codes (hash, client_id, client_name, redirect_uri, resource, scope, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    codeHash,
    r.clientId,
    r.clientName,
    r.redirectUri,
    r.resource,
    r.scope,
    r.challenge,
    now + CODE_MS,
  );
}

/** Keep a fresh pair on a grant; only their hashes are kept. */
function keepPair(
  sql: SqlStorage,
  f: Fresh,
  g: { id: string; scope: string },
  now: number,
): { pair: string; tokens: TokenPair } {
  const pair = crypto.randomUUID();
  const insert = (
    h: string,
    kind: "access" | "refresh",
    expires: number | null,
  ) =>
    sql.exec(
      "INSERT INTO connector_tokens (hash, grant_id, kind, pair, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      h,
      g.id,
      kind,
      pair,
      expires,
      now,
    );
  insert(f.accessHash, "access", now + ACCESS_MS);
  insert(f.refreshHash, "refresh", null);
  return {
    pair,
    tokens: {
      access_token: f.access,
      refresh_token: f.refresh,
      token_type: "Bearer",
      expires_in: ACCESS_MS / 1000,
      scope: g.scope,
    },
  };
}

/** RFC 7636: 43 to 128 characters of the unreserved set. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** The S256 challenge of a PKCE verifier; undefined for one RFC 7636 doesn't allow. */
export async function s256(verifier: string): Promise<string | undefined> {
  if (!VERIFIER.test(verifier)) return undefined;
  const d = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  let s = "";
  for (const x of d) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Exchange a code for the first pair: single use, before it expires, from the client and redirect
 * it was issued to, for the same resource, with the verifier its challenge was made from. A code
 * used twice revokes the grant its first use made (RFC 9700 §4.2.4's advice).
 */
export function exchangeCode(
  sql: SqlStorage,
  fresh: Fresh,
  x: {
    codeHash: string;
    /** s256 of the verifier the client sent (undefined: not a verifier). */
    verified: string | undefined;
    clientId: string;
    redirectUri: string;
    resource: string | undefined;
  },
  now: number,
): TokenPair | OAuthRefusal {
  const c = sql
    .exec<CodeRow>("SELECT * FROM connector_codes WHERE hash = ?", x.codeHash)
    .toArray()[0];
  if (c === undefined) return { error: "invalid_grant", why: "unknown code" };
  if (c.grant_id !== null) {
    revokeGrant(sql, c.grant_id, now);
    return {
      error: "invalid_grant",
      why: "code already used; its grant is revoked",
    };
  }
  if (now >= c.expires_at)
    return { error: "invalid_grant", why: "code expired" };
  if (c.client_id !== x.clientId)
    return { error: "invalid_grant", why: "code issued to another client" };
  if (c.redirect_uri !== x.redirectUri)
    return {
      error: "invalid_grant",
      why: "redirect_uri differs from the authorization request's",
    };
  if (x.resource !== undefined && x.resource !== c.resource)
    return {
      error: "invalid_target",
      why: "resource differs from the authorization request's",
    };
  if (x.verified === undefined || x.verified !== c.challenge)
    return {
      error: "invalid_grant",
      why: "code_verifier doesn't match the challenge",
    };
  const held = sql
    .exec<{ n: number }>(
      `SELECT count(*) AS n FROM connector_grants WHERE ${STANDS_SQL}`,
      now,
      now - IDLE_MS,
    )
    .one().n;
  if (held >= MAX_CONNECTIONS)
    return {
      error: "invalid_grant",
      why: `the account already holds ${MAX_CONNECTIONS} connections; revoke one in Settings → Connections`,
    };
  const id = crypto.randomUUID();
  sql.exec(
    "INSERT INTO connector_grants (id, client_id, client_name, redirect_uri, resource, scope, created_at, ends_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    c.client_id,
    c.client_name,
    c.redirect_uri,
    c.resource,
    c.scope,
    now,
    now + GRANT_MS,
    now,
  );
  sql.exec(
    "UPDATE connector_codes SET grant_id = ? WHERE hash = ?",
    id,
    c.hash,
  );
  return keepPair(sql, fresh, { id, scope: c.scope }, now).tokens;
}

/**
 * Rotate a refresh token: the next pair, and this one used. The token it just replaced may be used
 * once more within REFRESH_GRACE_MS: that mints a fresh pair and ends the pair the first use made, so
 * the grant keeps one live chain. Any other reuse revokes the grant. A refresh never moves the
 * grant's end.
 */
export function refresh(
  sql: SqlStorage,
  fresh: Fresh,
  x: { refreshHash: string; clientId: string; resource: string | undefined },
  now: number,
): TokenPair | OAuthRefusal {
  const t = sql
    .exec<TokenRow>(
      "SELECT * FROM connector_tokens WHERE hash = ? AND kind = 'refresh'",
      x.refreshHash,
    )
    .toArray()[0];
  if (t === undefined)
    return { error: "invalid_grant", why: "unknown refresh token" };
  const g = grantOf(sql, t.grant_id);
  if (g === undefined || !stands(g, now) || t.revoked_at !== null)
    return { error: "invalid_grant", why: "the connection has ended" };
  if (g.client_id !== x.clientId)
    return {
      error: "invalid_grant",
      why: "refresh token issued to another client",
    };
  if (x.resource !== undefined && x.resource !== g.resource)
    return {
      error: "invalid_target",
      why: "resource differs from the grant's",
    };
  if (t.rotated_at !== null) {
    // A retry only while the pair it replaced is still the newest: its refresh token unused.
    const successorUsed =
      t.successor !== null &&
      sql
        .exec(
          "SELECT 1 FROM connector_tokens WHERE pair = ? AND kind = 'refresh' AND rotated_at IS NOT NULL",
          t.successor,
        )
        .toArray().length > 0;
    const retry =
      t.grace_used === 0 &&
      t.successor !== null &&
      !successorUsed &&
      now - t.rotated_at < REFRESH_GRACE_MS;
    if (!retry) {
      revokeGrant(sql, g.id, now);
      return {
        error: "invalid_grant",
        why: "refresh token reused; the connection is revoked",
      };
    }
    // A retry: the pair the first use minted never reached the client, or did; either way it ends.
    sql.exec(
      "UPDATE connector_tokens SET revoked_at = ? WHERE pair = ? AND revoked_at IS NULL",
      now,
      t.successor,
    );
  }
  const next = keepPair(sql, fresh, g, now);
  sql.exec(
    "UPDATE connector_tokens SET rotated_at = coalesce(rotated_at, ?), successor = ?, grace_used = ? WHERE hash = ?",
    now,
    next.pair,
    t.rotated_at === null ? 0 : 1,
    t.hash,
  );
  sql.exec(
    "UPDATE connector_grants SET last_used_at = ? WHERE id = ?",
    now,
    g.id,
  );
  return next.tokens;
}

/**
 * The grant a live access token stands on, if it's for exactly this resource; undefined otherwise.
 * Touches the grant's last use (at most once a minute).
 */
export function standing(
  sql: SqlStorage,
  accessHash: string,
  resource: string,
  now: number,
): Standing | undefined {
  const t = sql
    .exec<TokenRow>(
      "SELECT * FROM connector_tokens WHERE hash = ? AND kind = 'access'",
      accessHash,
    )
    .toArray()[0];
  if (
    t === undefined ||
    t.revoked_at !== null ||
    t.expires_at === null ||
    now >= t.expires_at
  )
    return undefined;
  const g = grantOf(sql, t.grant_id);
  if (g === undefined || !stands(g, now) || g.resource !== resource)
    return undefined;
  if (now - g.last_used_at > 60_000)
    sql.exec(
      "UPDATE connector_grants SET last_used_at = ? WHERE id = ?",
      now,
      g.id,
    );
  return {
    grantId: g.id,
    clientId: g.client_id,
    clientName: g.client_name,
    resource: g.resource,
  };
}

/** The connections that stand, newest first (Settings → Connections). */
export function connections(sql: SqlStorage, now: number): Connection[] {
  return sql
    .exec<GrantRow>(
      `SELECT * FROM connector_grants WHERE ${STANDS_SQL} ORDER BY created_at DESC LIMIT ?`,
      now,
      now - IDLE_MS,
      MAX_CONNECTIONS,
    )
    .toArray()
    .map((g) => ({
      id: g.id,
      client_id: g.client_id,
      client_name: g.client_name,
      redirect_uri: g.redirect_uri,
      resource: g.resource,
      scope: g.scope,
      created_at: g.created_at,
      last_used_at: g.last_used_at,
      ends_at: Math.min(g.ends_at, g.last_used_at + IDLE_MS),
    }));
}
