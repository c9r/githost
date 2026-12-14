// githost as its own OAuth 2.1 authorization server for /mcp: the owner's connector (program
// projects/platform/notebooks/mcp.md, "The owner's connector" and "What VizMode's lessons change").
//
// - Discovery: protected-resource metadata (RFC 9728) and authorization-server metadata (RFC 8414).
// - Clients register only by a client ID metadata document: `client_id` is the https URL of a JSON
//   document naming the client and its redirect URIs. There is no registration endpoint.
// - GET /oauth/authorize checks the request against that document, then sends the browser to the
//   consent page (apps/web /oauth/consent) with the request sealed; the owner signs in there first.
// - The consent page posts back through /api/oauth/consent (a session only): a code in the owner's
//   Account DO, and the redirect back to the client.
// - POST /oauth/token exchanges a code (PKCE S256) or a refresh token for the next pair.
// - /api/user/connections lists and revokes connections (Settings → Connections).
//
// Every grant, code and token is bound to one resource, /mcp's canonical URL, compared exactly.
// Each request makes a fixed number of subrequests: at most the per-address limiter, one client
// document fetch (cached per isolate) and one Account DO call.

import {
  type Env,
  json,
  publicOrigin,
  accountStub,
  accountStubByLogin,
} from "../env";
import { authenticate } from "../auth/authorize";
import { hookTargetRefusal } from "../hooks/target";
import { seal, unseal } from "../signin/seal";
import { parseToken } from "../accounts/tokens";
import type { CodeRequest } from "../accounts/connector";
import { isJsonObject, type Json } from "../json";

/** The scopes githost grants: the connector's tools, and a refresh token. */
const SCOPES = ["mcp", "offline_access"] as const;
/** How long the sealed request lasts between authorize and the owner's consent. */
const REQUEST_MS = 10 * 60_000;
/** A client document's most bytes, and how long a fetch of one may take. */
const DOC_MAX = 16 * 1024;
const DOC_TIMEOUT_MS = 5_000;
/** How long a fetched client document is reused, per isolate. */
const DOC_CACHE_MS = 5 * 60_000;

/** /mcp's canonical URL: the one resource githost grants, with no trailing slash. */
export const mcpResource = (env: Env, url: URL): string =>
  `${publicOrigin(env, url)}/mcp`;

/** The protected-resource metadata's URL, for /mcp's 401 (`resource_metadata`). */
export const resourceMetadataUrl = (env: Env, url: URL): string =>
  `${publicOrigin(env, url)}/.well-known/oauth-protected-resource/mcp`;

const OAUTH_PATH =
  /^\/(?:\.well-known\/oauth-(?:protected-resource(?:\/mcp)?|authorization-server)|oauth\/(?:authorize|token)|api\/oauth\/(?:request|consent)|api\/user\/connections(?:\/[^/]+)?)$/;

/** Is this one of the authorization server's paths? */
export const isOAuthPath = (path: string): boolean => OAUTH_PATH.test(path);

const noStore = (r: Response): Response => {
  r.headers.set("cache-control", "no-store");
  return r;
};

/** A redirect nothing caches. */
const redirectTo = (location: string, status: 302 | 303): Response =>
  new Response(null, {
    status,
    headers: { location, "cache-control": "no-store" },
  });

/** An OAuth error body (RFC 6749 §5.2). */
const oauthError = (status: number, error: string, description: string) =>
  noStore(json({ error, error_description: description }, status));

/** The client's address, for the per-address limits. */
const clientIp = (req: Request): string | null =>
  req.headers.get("cf-connecting-ip");

/**
 * Under the per-address limit (the ANON_LIMITER binding, one call)? authorize and token make githost
 * fetch a URL the client names, so both are limited. A request from inside (no CF-Connecting-IP)
 * isn't, and a limiter that fails lets the request through, as everywhere else.
 */
async function withinLimit(
  env: Env,
  req: Request,
  what: string,
): Promise<boolean> {
  const ip = clientIp(req);
  if (ip === null || env.ANON_LIMITER === undefined) return true;
  return env.ANON_LIMITER.limit({ key: `oauth-${what}:${ip}` }).then(
    (r) => r.success,
    () => true,
  );
}

/** The client a metadata document describes, as githost uses it. */
interface Client {
  id: string;
  name: string;
  redirectUris: string[];
}

const docCache = new Map<string, { at: number; client: Client }>();

const loopbackHost = (h: string): boolean =>
  h === "localhost" || h === "127.0.0.1" || h === "[::1]";

/** Loopback flag: tests' local client documents and redirects. Never on by default. */
const allowLoopback = (env: Env): boolean =>
  env.OAUTH_CIMD_ALLOW_LOOPBACK === "1";

/** Why `clientId` can't name a client document, or undefined. */
function clientIdRefusal(env: Env, clientId: string): string | undefined {
  let u: URL;
  try {
    u = new URL(clientId);
  } catch {
    return "client_id must be the URL of the client's metadata document";
  }
  const loopback =
    allowLoopback(env) && u.protocol === "http:" && loopbackHost(u.hostname);
  if (u.protocol !== "https:" && !loopback)
    return "client_id must be an https URL";
  if (u.hash !== "" || u.username !== "" || u.password !== "")
    return "client_id must have no fragment or credentials";
  if (
    u.pathname === "/" ||
    u.pathname.split("/").some((s) => s === "." || s === "..")
  )
    return "client_id must have a path, with no dot segments";
  const refused = hookTargetRefusal(
    u,
    allowLoopback(env) ? { WEBHOOK_PRIVATE_TARGETS: "allow" } : {},
  );
  return refused === null ? undefined : `client_id ${refused}`;
}

/**
 * A redirect githost will send a browser to: https, or http on a loopback host (a native app's
 * local listener, RFC 8252 §7.3), with no fragment and no credentials. Never `javascript:`, `data:`
 * or an app's own scheme: githost echoes the redirect as a Location, and the consent page's CSP
 * allows its origin, which for those is "null".
 */
function usableRedirect(x: string): boolean {
  let u: URL;
  try {
    u = new URL(x);
  } catch {
    return false;
  }
  if (u.hash !== "" || u.username !== "" || u.password !== "") return false;
  return (
    u.protocol === "https:" ||
    (u.protocol === "http:" && loopbackHost(u.hostname))
  );
}

/**
 * A name from a stranger's document, made safe to show and to write into a commit: every run of
 * whitespace, control (\p{Cc}), line or paragraph separator, or format character (\p{Cf}: bidi
 * overrides like U+202E, zero-width joiners) becomes one space; then trimmed, at most 100 characters.
 * The consent page, Connections and a commit's `Via-Client:` trailer all show this one name, so no
 * name can start a line, a trailer of its own, or reorder what's shown.
 */
export function displayName(raw: string): string {
  const flat = raw.replace(/[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  let out = "";
  let n = 0;
  // At most 100 characters as people see them: a cut never splits an emoji or an accent.
  for (const { segment } of new Intl.Segmenter().segment(flat)) {
    if (n === 100) break;
    out += segment;
    n++;
  }
  return out.trim();
}

/** Read at most DOC_MAX bytes of a response; undefined when it's longer. */
async function capped(res: Response): Promise<string | undefined> {
  // workers-types leave a body's chunks `any`: a fetched body's are bytes.
  const reader = (res.body as ReadableStream<Uint8Array> | null)?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > DOC_MAX) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * The client a metadata document describes (one fetch: https, no redirects followed, at most 16 KiB,
 * a 5 s timeout), or why it can't be used. Cached per isolate, so a burst of authorizes is one fetch.
 */
async function clientOf(env: Env, clientId: string): Promise<Client | string> {
  const refused = clientIdRefusal(env, clientId);
  if (refused !== undefined) return refused;
  const cached = docCache.get(clientId);
  if (cached !== undefined && Date.now() - cached.at < DOC_CACHE_MS)
    return cached.client;
  let res: Response;
  try {
    res = await fetch(clientId, {
      redirect: "manual",
      signal: AbortSignal.timeout(DOC_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
  } catch {
    return "the client's metadata document couldn't be fetched";
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    return `the client's metadata document answered ${res.status}`;
  }
  const text = await capped(res);
  if (text === undefined)
    return "the client's metadata document is over 16 KiB";
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return "the client's metadata document isn't JSON";
  }
  if (typeof doc !== "object" || doc === null)
    return "the client's metadata document isn't a JSON object";
  const d = doc as Record<string, unknown>;
  if (d.client_id !== clientId)
    return "the client's metadata document names another client_id";
  const uris = d.redirect_uris;
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    !uris.every((x) => typeof x === "string")
  )
    return "the client's metadata document lists no redirect_uris";
  // The ones githost can send a browser to; the rest are left out, and none at all refuses it.
  const usable = uris.filter(usableRedirect);
  if (usable.length === 0)
    return "the client's metadata document lists no https (or loopback http) redirect_uris";
  const method = d.token_endpoint_auth_method;
  if (method !== undefined && method !== "none")
    return "githost accepts public clients only (token_endpoint_auth_method none)";
  const host = new URL(clientId).host;
  const name =
    typeof d.client_name === "string" && displayName(d.client_name) !== ""
      ? displayName(d.client_name)
      : host;
  const client: Client = { id: clientId, name, redirectUris: usable };
  docCache.set(clientId, { at: Date.now(), client });
  return client;
}

/** `redirect` is one the client listed: exactly, or a loopback one with any port (RFC 8252 §7.3). */
function redirectListed(client: Client, redirect: string): boolean {
  if (client.redirectUris.includes(redirect)) return true;
  let r: URL;
  try {
    r = new URL(redirect);
  } catch {
    return false;
  }
  if (r.protocol !== "http:" || !loopbackHost(r.hostname)) return false;
  return client.redirectUris.some((x) => {
    try {
      const u = new URL(x);
      return (
        u.protocol === "http:" &&
        u.hostname === r.hostname &&
        u.pathname === r.pathname &&
        u.search === r.search
      );
    } catch {
      return false;
    }
  });
}

/** The authorization request, sealed between authorize and the owner's consent. */
interface Sealed extends Record<string, unknown> {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  scope: string;
  resource: string;
  challenge: string;
  state: string | null;
}

/** The redirect back to the client with `params` and `iss` (RFC 9207). */
function back(
  redirect: string,
  params: Record<string, string | null>,
  iss: string,
): string {
  const u = new URL(redirect);
  for (const [k, v] of Object.entries(params))
    if (v !== null) u.searchParams.set(k, v);
  u.searchParams.set("iss", iss);
  return u.toString();
}

/** An error the browser is shown (no redirect: the client or its redirect isn't trusted yet). */
const shown = (status: number, error: string, description: string): Response =>
  noStore(
    new Response(
      `<!doctype html><meta charset="utf-8"><title>Can't connect</title><h1>Can't connect</h1><p>${description.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`)}</p><p><small>${error}</small></p>`,
      { status, headers: { "content-type": "text/html; charset=utf-8" } },
    ),
  );

/** GET /oauth/authorize: check the request, then the consent page (which signs the owner in first). */
async function authorize(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "GET")
    return oauthError(405, "invalid_request", "use GET");
  const secret = env.AUTH_SECRET ?? "";
  if (secret === "")
    return shown(
      503,
      "server_error",
      "This githost isn't set up to grant connections (AUTH_SECRET).",
    );
  if (!(await withinLimit(env, req, "authorize")))
    return shown(
      429,
      "temporarily_unavailable",
      "Too many requests from your address; try again in a minute.",
    );
  const q = url.searchParams;
  const clientId = q.get("client_id") ?? "";
  const client = await clientOf(env, clientId);
  if (typeof client === "string") return shown(400, "invalid_client", client);
  const asked = q.get("redirect_uri");
  const redirect =
    asked ??
    (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
  if (
    redirect === undefined ||
    !usableRedirect(redirect) ||
    !redirectListed(client, redirect)
  )
    return shown(
      400,
      "invalid_request",
      "redirect_uri isn't one the client's metadata document lists.",
    );
  // From here the redirect is trusted: errors go back to the client.
  const iss = publicOrigin(env, url);
  const state = q.get("state");
  const fail = (error: string, description: string) =>
    redirectTo(
      back(redirect, { error, error_description: description, state }, iss),
      302,
    );
  if (q.get("response_type") !== "code")
    return fail("unsupported_response_type", "response_type must be code");
  const challenge = q.get("code_challenge") ?? "";
  if (
    q.get("code_challenge_method") !== "S256" ||
    !/^[A-Za-z0-9_-]{43}$/.test(challenge)
  )
    return fail(
      "invalid_request",
      "PKCE with S256 is required (code_challenge, code_challenge_method=S256)",
    );
  const resource = mcpResource(env, url);
  const named = q.get("resource");
  if (named !== null && named !== resource)
    return fail("invalid_target", `resource must be ${resource}`);
  const wanted = (q.get("scope") ?? "mcp").split(" ").filter((s) => s !== "");
  if (wanted.some((s) => !(SCOPES as readonly string[]).includes(s)))
    return fail("invalid_scope", `scopes githost grants: ${SCOPES.join(", ")}`);
  const scope = [...new Set(["mcp", ...wanted])].join(" ");
  const sealed = await seal(
    secret,
    "oauth-authorize",
    {
      client_id: client.id,
      client_name: client.name,
      redirect_uri: redirect,
      scope,
      resource,
      challenge,
      state,
    } satisfies Sealed,
    REQUEST_MS,
  );
  return redirectTo(
    `${iss}/oauth/consent?${new URLSearchParams({ req: sealed }).toString()}`,
    303,
  );
}

/** A form body, at most 10 KB (the token endpoint's). */
async function form(req: Request): Promise<URLSearchParams | undefined> {
  const t = req.headers.get("content-type") ?? "";
  if (!t.startsWith("application/x-www-form-urlencoded")) return undefined;
  const body = await req.text();
  return body.length > 10_000 ? undefined : new URLSearchParams(body);
}

/** POST /oauth/token: a code or a refresh token for the next pair, from the owner's Account DO. */
async function token(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST")
    return oauthError(405, "invalid_request", "use POST");
  if (!(await withinLimit(env, req, "token")))
    return oauthError(
      429,
      "temporarily_unavailable",
      "too many requests from this address",
    );
  const f = await form(req);
  if (f === undefined)
    return oauthError(
      400,
      "invalid_request",
      "send application/x-www-form-urlencoded, at most 10 KB",
    );
  const grant = f.get("grant_type");
  const clientId = f.get("client_id") ?? "";
  const named = f.get("resource");
  const resource = mcpResource(env, url);
  if (named !== null && named !== resource)
    return oauthError(400, "invalid_target", `resource must be ${resource}`);
  const presented =
    grant === "authorization_code"
      ? f.get("code")
      : grant === "refresh_token"
        ? f.get("refresh_token")
        : null;
  if (grant !== "authorization_code" && grant !== "refresh_token")
    return oauthError(
      400,
      "unsupported_grant_type",
      "grant_type: authorization_code or refresh_token",
    );
  const t = presented === null ? null : parseToken(presented);
  if (t === null || t.kind !== (grant === "authorization_code" ? "c" : "r"))
    return oauthError(
      400,
      "invalid_grant",
      grant === "authorization_code" ? "unknown code" : "unknown refresh token",
    );
  if (clientId === "")
    return oauthError(400, "invalid_request", "client_id is required");
  const owner = accountStubByLogin(env, t.login);
  const out =
    grant === "authorization_code"
      ? await owner.connectorToken({
          grant,
          code: presented ?? "",
          verifier: f.get("code_verifier") ?? "",
          clientId,
          redirectUri: f.get("redirect_uri") ?? "",
          resource: named ?? undefined,
        })
      : await owner.connectorToken({
          grant,
          refreshToken: presented ?? "",
          clientId,
          resource: named ?? undefined,
        });
  if ("error" in out) return oauthError(400, out.error, out.why);
  return noStore(json(out));
}

/** The consent page's view of a sealed request: what it names, never the challenge. */
const requestView = (r: Sealed) => ({
  client_id: r.client_id,
  client_name: r.client_name,
  client_host: new URL(r.client_id).host,
  redirect_uri: r.redirect_uri,
  redirect_origin: new URL(r.redirect_uri).origin,
  scope: r.scope,
  resource: r.resource,
});

/**
 * The web app's calls, as the signed-in person (a session: an agent's token can't grant or list
 * connections): GET /api/oauth/request?req=, POST /api/oauth/consent {req, approve}, and
 * GET and DELETE /api/user/connections[/<id>].
 */
async function personal(req: Request, env: Env, url: URL): Promise<Response> {
  const who = await authenticate(env, req);
  if (
    who.account === null ||
    who.session === null ||
    who.account.type !== "User"
  )
    return json(
      { message: "sign in as a person to manage connections" },
      who.badCredentials ? 401 : 403,
    );
  const owner = accountStub(env, who.account);
  const secret = env.AUTH_SECRET ?? "";
  const path = url.pathname;
  if (path === "/api/oauth/request" && req.method === "GET") {
    const r = await unseal<Sealed>(
      secret,
      "oauth-authorize",
      url.searchParams.get("req") ?? undefined,
    );
    return r === undefined
      ? json(
          {
            message:
              "this request has expired: start connecting again from the client",
          },
          410,
        )
      : noStore(json(requestView(r)));
  }
  if (path === "/api/oauth/consent" && req.method === "POST") {
    // Bad JSON, and JSON that isn't an object (`null` among them), alike.
    const body = await req.json<Json>().catch(() => null);
    if (!isJsonObject(body))
      return json({ message: "send JSON: {req, approve}" }, 400);
    const r = await unseal<Sealed>(
      secret,
      "oauth-authorize",
      typeof body.req === "string" ? body.req : undefined,
    );
    if (r === undefined)
      return json(
        {
          message:
            "this request has expired: start connecting again from the client",
        },
        410,
      );
    const iss = publicOrigin(env, url);
    if (body.approve !== true)
      return noStore(
        json({
          redirect: back(
            r.redirect_uri,
            {
              error: "access_denied",
              error_description: "the owner declined",
              state: r.state,
            },
            iss,
          ),
        }),
      );
    const request: CodeRequest = {
      clientId: r.client_id,
      clientName: r.client_name,
      redirectUri: r.redirect_uri,
      resource: r.resource,
      scope: r.scope,
      challenge: r.challenge,
    };
    const code = await owner.connectorCode(request);
    if (code === undefined)
      return json({ message: "this account can't hold a connection" }, 403);
    return noStore(
      json({ redirect: back(r.redirect_uri, { code, state: r.state }, iss) }),
    );
  }
  if (path === "/api/user/connections" && req.method === "GET")
    return noStore(json(await owner.connectorList()));
  const id = /^\/api\/user\/connections\/([^/]+)$/.exec(path)?.[1];
  if (id !== undefined && req.method === "DELETE")
    return (await owner.connectorRevoke(decodeURIComponent(id)))
      ? new Response(null, { status: 204 })
      : json({ message: "no such connection" }, 404);
  return json({ message: "not found" }, 404);
}

/** Every path isOAuthPath names. */
export async function oauth(
  req: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const path = url.pathname;
  const origin = publicOrigin(env, url);
  if (path.startsWith("/.well-known/")) {
    if (req.method !== "GET") return json({ message: "use GET" }, 405);
    if (path === "/.well-known/oauth-authorization-server")
      return json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
        scopes_supported: SCOPES,
      });
    return json({
      resource: mcpResource(env, url),
      authorization_servers: [origin],
      scopes_supported: SCOPES,
      bearer_methods_supported: ["header"],
      resource_name: "githost",
    });
  }
  if (path === "/oauth/authorize") return authorize(req, env, url);
  if (path === "/oauth/token") return token(req, env, url);
  return personal(req, env, url);
}
