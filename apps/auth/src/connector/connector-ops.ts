// The connector aspect's rules (design/account.md; ported from the gateway's accounts/connector.ts):
// githost as mcp's OAuth 2.1 authorization server, its state at the person who authorized. A code is
// single use, bound to its client, redirect, PKCE challenge and resource, and a second use revokes
// the grant its first use made (RFC 9700 §4.2.4). Refresh tokens rotate: the one just replaced may
// be used once more within REFRESH_GRACE_MS (a client whose answer was lost), which ends the pair the
// first use made; any other reuse revokes the grant. Secrets are minted and hashed before each
// transaction, so every rule runs in one transactionSync and two uses can't both see a token unused.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Credential from "../credential/credential.ts";
import type * as Service from "../service/service.ts";
import type * as Connector from "./connector.ts";
import * as ConnectorSql from "./connector-sql.ts";

/** An access token's life. */
const ACCESS_MS = 3_600_000;
/** A code's life: the redirect back and one exchange. */
const CODE_MS = 60_000;
/** A grant unused this long ends. */
const IDLE_MS = 30 * 86_400_000;
/** A grant ends this long after it was granted, however it's used. */
const GRANT_MS = 365 * 86_400_000;
/**
 * How long after a refresh the token it replaced may be used once more. A retry comes within
 * seconds; every second of grace is a second a stolen token works.
 */
const REFRESH_GRACE_MS = 60_000;
/** Most connections a person holds at once: Settings → Connections lists them all. */
const MAX_CONNECTIONS = 100;
/** The scopes githost grants: mcp's tools, and a refresh token. */
const SCOPES: readonly string[] = ["mcp", "offline_access"];
/**
 * A grant's access token touches its last use at most this often, as a token does
 * (Credential.TOUCH_MS): an idle grant ends IDLE_MS after it, and to the hour is what anyone reads.
 */
const TOUCH_MS = 3_600_000;

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636: 43 to 128 characters of the unreserved set. */
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** An OAuth refusal of a code or refresh token: the token endpoint answers it as RFC 6749 §5.2. */
const refused = (
  error: "invalid_grant" | "invalid_target",
  why: string,
): HttpError => new HttpError({ status: 400, type: error, message: why });

const text = (value: unknown, name: string, max: number): string => {
  if (typeof value !== "string" || value === "" || value.length > max)
    throw invalid(
      name + ": a string of at most " + String(max) + " characters",
    );
  return value;
};

/** POST /connector/codes' body. */
function parseCodeBody(body: unknown): Connector.CodeBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { scopes, codeChallenge } = body;
  if (
    !Array.isArray(scopes) ||
    scopes.length === 0 ||
    !scopes.every((s) => typeof s === "string" && SCOPES.includes(s))
  )
    throw invalid("scopes: of " + SCOPES.join(", "));
  if (typeof codeChallenge !== "string" || !PKCE_CHALLENGE.test(codeChallenge))
    throw invalid("codeChallenge: an S256 PKCE challenge");
  return {
    clientId: text(body["clientId"], "clientId", 2000),
    clientName: text(body["clientName"], "clientName", 200),
    redirectUri: text(body["redirectUri"], "redirectUri", 2000),
    scopes: scopes.flatMap((s) => (typeof s === "string" ? [s] : [])),
    resource: text(body["resource"], "resource", 2000),
    codeChallenge,
  };
}

/** POST /connector/token's body. */
function parseTokenBody(body: unknown): Connector.TokenBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const clientId = text(body["clientId"], "clientId", 2000);
  if (body["grantType"] === "refresh_token")
    return { grantType: "refresh_token", clientId };
  if (body["grantType"] !== "authorization_code")
    throw invalid("grantType: authorization_code or refresh_token");
  const { redirectUri, codeVerifier } = body;
  return {
    grantType: "authorization_code",
    clientId,
    redirectUri: typeof redirectUri === "string" ? redirectUri : "",
    codeVerifier: typeof codeVerifier === "string" ? codeVerifier : "",
  };
}

/** POST /connector/revoke's body. */
function parseRevokeBody(body: unknown): Connector.RevokeBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  return { clientId: text(body["clientId"], "clientId", 2000) };
}

/** Only a person who can sign in holds connections. */
function requirePerson(context: Account.Context): void {
  const { entity } = context;
  if (
    entity.type !== "User" ||
    entity.revokedAt !== null ||
    entity.retiredAt !== null
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "Only a person can hold a connection",
    });
}

/** POST /connector/codes: keep a one-use code for what the person approved; only its hash stays. */
async function issueCode(
  context: Account.Context,
  body: Connector.CodeBody,
  now: number,
): Promise<Connector.Code> {
  requirePerson(context);
  const code = Credential.mint("c", context.entity.accountId);
  const hash = await Credential.hash(code);
  const expiresAt = now + CODE_MS;
  ConnectorSql.insertCode(
    context.sql,
    {
      hash,
      clientId: body.clientId,
      clientName: body.clientName,
      redirectUri: body.redirectUri,
      resource: body.resource,
      scope: body.scopes.join(" "),
      challenge: body.codeChallenge,
      expiresAt,
      grantId: null,
    },
    now - CODE_MS,
  );
  return { code, expiresAt };
}

/** The S256 challenge of a PKCE verifier; undefined for one RFC 7636 doesn't allow. */
async function s256(verifier: string): Promise<string | undefined> {
  if (!PKCE_VERIFIER.test(verifier)) return undefined;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The next pair, minted and hashed ahead of the transaction that keeps them. */
interface Fresh {
  readonly access: string;
  readonly refresh: string;
  readonly accessHash: string;
  readonly refreshHash: string;
}

async function freshPair(accountId: number): Promise<Fresh> {
  const access = Credential.mint("u", accountId);
  const refresh = Credential.mint("r", accountId);
  return {
    access,
    refresh,
    accessHash: await Credential.hash(access),
    refreshHash: await Credential.hash(refresh),
  };
}

const stands = (grant: ConnectorSql.GrantRow, now: number): boolean =>
  grant.revokedAt === null &&
  now < grant.endsAt &&
  now - grant.lastUsedAt < IDLE_MS;

/** Keep a fresh pair on a grant; the tokens as the token endpoint answers them. */
function keepPair(
  context: Account.Context,
  fresh: Fresh,
  grant: { readonly id: string; readonly scope: string },
  now: number,
): { readonly pair: string; readonly tokens: Connector.Tokens } {
  const pair = crypto.randomUUID();
  const row = {
    grantId: grant.id,
    pair,
    rotatedAt: null,
    successor: null,
    graceUsed: 0,
    revokedAt: null,
    createdAt: now,
  };
  ConnectorSql.insertToken(context.sql, {
    ...row,
    hash: fresh.accessHash,
    kind: "access",
    expiresAt: now + ACCESS_MS,
  });
  ConnectorSql.insertToken(context.sql, {
    ...row,
    hash: fresh.refreshHash,
    kind: "refresh",
    expiresAt: null,
  });
  return {
    pair,
    tokens: {
      access_token: fresh.access,
      token_type: "Bearer",
      expires_in: ACCESS_MS / 1000,
      refresh_token: fresh.refresh,
      scope: grant.scope,
    },
  };
}

type Outcome = Connector.Tokens | HttpError;

/** A code for the first pair (see the header). */
function exchangeCode(
  context: Account.Context,
  fresh: Fresh,
  x: {
    readonly codeHash: string;
    readonly verified: string | undefined;
    readonly clientId: string;
    readonly redirectUri: string;
  },
  now: number,
): Outcome {
  const { sql } = context;
  const code = ConnectorSql.selectCode(sql, x.codeHash);
  if (code === undefined) return refused("invalid_grant", "unknown code");
  if (code.grantId !== null) {
    ConnectorSql.revokeGrant(sql, code.grantId, now);
    return refused("invalid_grant", "code already used; its grant is revoked");
  }
  if (now >= code.expiresAt) return refused("invalid_grant", "code expired");
  if (code.clientId !== x.clientId)
    return refused("invalid_grant", "code issued to another client");
  if (code.redirectUri !== x.redirectUri)
    return refused(
      "invalid_grant",
      "redirect_uri differs from the authorization request's",
    );
  if (x.verified === undefined || x.verified !== code.challenge)
    return refused(
      "invalid_grant",
      "code_verifier doesn't match the challenge",
    );
  if (ConnectorSql.countStanding(sql, now, now - IDLE_MS) >= MAX_CONNECTIONS)
    return refused(
      "invalid_grant",
      "the account already holds " +
        String(MAX_CONNECTIONS) +
        " connections; revoke one in Settings → Connections",
    );
  const grant = ConnectorSql.insertGrant(sql, {
    id: crypto.randomUUID(),
    clientId: code.clientId,
    clientName: code.clientName,
    redirectUri: code.redirectUri,
    resource: code.resource,
    scope: code.scope,
    createdAt: now,
    endsAt: now + GRANT_MS,
    lastUsedAt: now,
    revokedAt: null,
  });
  ConnectorSql.useCode(sql, code.hash, grant.id);
  return keepPair(context, fresh, grant, now).tokens;
}

/** A refresh token for the next pair (see the header). A refresh never moves the grant's end. */
function refresh(
  context: Account.Context,
  fresh: Fresh,
  x: { readonly refreshHash: string; readonly clientId: string },
  now: number,
): Outcome {
  const { sql } = context;
  const token = ConnectorSql.selectToken(sql, x.refreshHash, "refresh");
  if (token === undefined)
    return refused("invalid_grant", "unknown refresh token");
  const grant = ConnectorSql.selectGrant(sql, token.grantId);
  if (grant === undefined || !stands(grant, now) || token.revokedAt !== null)
    return refused("invalid_grant", "the connection has ended");
  if (grant.clientId !== x.clientId)
    return refused("invalid_grant", "refresh token issued to another client");
  if (token.rotatedAt !== null) {
    // A retry only while the pair it made is still the newest: that pair's refresh token unused.
    const retry =
      token.graceUsed === 0 &&
      token.successor !== null &&
      !ConnectorSql.pairRotated(sql, token.successor) &&
      now - token.rotatedAt < REFRESH_GRACE_MS;
    if (!retry || token.successor === null) {
      ConnectorSql.revokeGrant(sql, grant.id, now);
      return refused(
        "invalid_grant",
        "refresh token reused; the connection is revoked",
      );
    }
    // The pair the first use made ends, whether or not it reached the client.
    ConnectorSql.revokePair(sql, token.successor, now);
  }
  const next = keepPair(context, fresh, grant, now);
  ConnectorSql.rotate(
    sql,
    token.hash,
    next.pair,
    token.rotatedAt !== null,
    now,
  );
  ConnectorSql.touchGrant(sql, grant.id, now);
  return next.tokens;
}

/**
 * POST /connector/token: the bearer (a code, or a refresh token) and the body to the next pair. The
 * bearer must be this person's, of the kind its grant type takes; anything else is invalid_grant.
 */
async function exchange(
  context: Account.Context,
  bearer: string,
  body: Connector.TokenBody,
  now: number,
): Promise<Connector.Tokens> {
  requirePerson(context);
  const parsed = Credential.parse(bearer);
  const kind = body.grantType === "authorization_code" ? "c" : "r";
  if (
    parsed === undefined ||
    parsed.version !== Credential.VERSION ||
    parsed.kind !== kind ||
    parsed.accountId !== context.entity.accountId
  )
    throw refused(
      "invalid_grant",
      kind === "c" ? "unknown code" : "unknown refresh token",
    );
  const hash = await Credential.hash(bearer);
  const fresh = await freshPair(context.entity.accountId);
  const verified =
    body.grantType === "authorization_code"
      ? await s256(body.codeVerifier)
      : undefined;
  // The refusals that revoke a grant are written: the transaction commits, then the answer refuses.
  const outcome = context.storage.transactionSync((): Outcome =>
    body.grantType === "authorization_code"
      ? exchangeCode(
          context,
          fresh,
          {
            codeHash: hash,
            verified,
            clientId: body.clientId,
            redirectUri: body.redirectUri,
          },
          now,
        )
      : refresh(
          context,
          fresh,
          { refreshHash: hash, clientId: body.clientId },
          now,
        ),
  );
  if (outcome instanceof HttpError) throw outcome;
  return outcome;
}

/**
 * mcp's canonical URL, with no trailing slash: the one resource githost grants, and the one a
 * connector token is checked against. MCP_ORIGIN is the instance's own host, where mcp takes /mcp,
 * the setting mcp's own protected-resource metadata names it from (config/worker-config.ts).
 */
function mcpResource(env: { readonly MCP_ORIGIN: string }): string {
  return env.MCP_ORIGIN.trim().replace(/\/+$/, "") + "/mcp";
}

/**
 * Whether `named` (a client's `resource`) is mcp: its URL, or the one at mcp.<host>, mcp's first
 * address, which still answers and whose metadata names itself. Either way the grant is for
 * mcpResource, so one token works at both.
 */
function namesMcp(
  env: { readonly MCP_ORIGIN: string },
  named: string,
): boolean {
  const resource = mcpResource(env);
  if (named === resource) return true;
  const own = new URL(resource);
  return named === own.protocol + "//mcp." + own.host + "/mcp";
}

/** What a live access token stands on: its grant, and when the token itself ends. */
interface Standing {
  readonly grant: ConnectorSql.GrantRow;
  readonly expiresAt: number;
}

/** The grant a live access token stands on, for exactly `resource`; undefined otherwise. */
function standing(
  context: Account.Context,
  accessHash: string,
  resource: string,
  now: number,
): Standing | undefined {
  const { sql } = context;
  const token = ConnectorSql.selectToken(sql, accessHash, "access");
  if (
    token === undefined ||
    token.revokedAt !== null ||
    token.expiresAt === null ||
    now >= token.expiresAt
  )
    return undefined;
  const grant = ConnectorSql.selectGrant(sql, token.grantId);
  if (grant === undefined || !stands(grant, now) || grant.resource !== resource)
    return undefined;
  if (now - grant.lastUsedAt > TOUCH_MS)
    ConnectorSql.touchGrant(sql, grant.id, now);
  return { grant, expiresAt: token.expiresAt };
}

/** GET /connector/grants: the connections that stand, newest first. */
function grants(context: Account.Context, now: number): Connector.Grants {
  const connections: Service.Connection[] = ConnectorSql.selectStanding(
    context.sql,
    now,
    now - IDLE_MS,
    MAX_CONNECTIONS,
  ).map((g) => ({
    id: g.id,
    clientId: g.clientId,
    clientName: g.clientName,
    redirectUri: g.redirectUri,
    scopes: g.scope.split(" ").filter((s) => s !== ""),
    createdAt: g.createdAt,
    lastUsedAt: g.lastUsedAt,
    endsAt: Math.min(g.endsAt, g.lastUsedAt + IDLE_MS),
  }));
  return { connections };
}

/** DELETE /connector/grants/:id: end a connection and its tokens; 404 when it doesn't stand. */
function revoke(context: Account.Context, id: string, now: number): void {
  if (!ConnectorSql.revokeGrant(context.sql, id, now))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
}

/**
 * POST /connector/revoke (RFC 7009): a client gives back an access or refresh token of its own, and
 * its connection ends, as ending it in Settings → Connections does: every token the grant issued
 * with it. A token githost doesn't know, or one already ended, changes nothing and answers the same,
 * so the answer doesn't say which tokens exist. Another client's token is refused (invalid_client),
 * and stands.
 */
async function giveBack(
  context: Account.Context,
  bearer: string,
  body: Connector.RevokeBody,
  now: number,
): Promise<void> {
  const parsed = Credential.parse(bearer);
  if (
    parsed === undefined ||
    parsed.version !== Credential.VERSION ||
    (parsed.kind !== "u" && parsed.kind !== "r") ||
    parsed.accountId !== context.entity.accountId
  )
    return;
  const hash = await Credential.hash(bearer);
  const kind = parsed.kind === "u" ? "access" : "refresh";
  const refusal = context.storage.transactionSync((): HttpError | undefined => {
    const { sql } = context;
    const token = ConnectorSql.selectToken(sql, hash, kind);
    if (token === undefined) return undefined;
    const grant = ConnectorSql.selectGrant(sql, token.grantId);
    if (grant === undefined) return undefined;
    if (grant.clientId !== body.clientId)
      return new HttpError({
        status: 401,
        type: "invalid_client",
        message: "the token was issued to another client",
      });
    ConnectorSql.revokeGrant(sql, grant.id, now);
    return undefined;
  });
  if (refusal !== undefined) throw refusal;
}

export type { Standing };
export {
  ACCESS_MS,
  CODE_MS,
  GRANT_MS,
  IDLE_MS,
  MAX_CONNECTIONS,
  REFRESH_GRACE_MS,
  SCOPES,
  exchange,
  giveBack,
  grants,
  issueCode,
  mcpResource,
  namesMcp,
  parseCodeBody,
  parseRevokeBody,
  parseTokenBody,
  revoke,
  s256,
  standing,
  stands,
};
