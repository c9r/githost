// githost as its own OAuth 2.1 authorization server for mcp (routes.ts PUBLIC_ROUTES; ported from the
// gateway's oauth/oauth.ts): the authorization server's metadata (RFC 8414), GET /oauth/authorize,
// POST /oauth/token, and POST /oauth/revoke (RFC 7009), where a client gives back its own token.
// Clients register only by a client ID metadata document (client-document.ts).
// Authorize checks the request against that document and sends the browser to web's consent page,
// /connect?req=<sealed request>, which signs the person in first; consent comes back through the
// service scope (oauth-service.ts). The token endpoint exchanges a code (PKCE S256) or a refresh
// token at the person's Account, which the token names. Every grant, code and token is for one
// resource, mcp's canonical URL, compared exactly. The protected resource's metadata is mcp's.
import { HttpError } from "@githost/lib/http-error";
import type { Env } from "../cloudflare.ts";
import * as ConnectorClient from "../connector/connector-client.ts";
import * as ConnectorOps from "../connector/connector-ops.ts";
import * as Credential from "../credential/credential.ts";
import { seal } from "../signin/seal.ts";
import type { FlowAccess } from "../signin/signin-flow.ts";
import { clientOf, redirectListed, usableRedirect } from "./client-document.ts";

/** How long the sealed request lasts between authorize and the person's consent. */
const REQUEST_MS = 10 * 60_000;
/** The seal's use: what oauth-service.ts opens. */
const REQUEST_SEAL = "oauth-request";
/** The token endpoint's most form bytes. */
const MAX_FORM = 10_000;

/** The public origin, without a trailing slash: the issuer. */
const issuerOf = (env: Env): string => env.PUBLIC_ORIGIN.replace(/\/+$/, "");

/** The authorization request, sealed between authorize and the person's consent. */
interface SealedRequest {
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly resource: string;
  readonly challenge: string;
  readonly state: string | null;
}

const noStore = (response: Response): Response => {
  response.headers.set("Cache-Control", "no-store");
  return response;
};

function redirectTo(location: string, status: 302 | 303): Response {
  return new Response(null, {
    status,
    headers: { Location: location, "Cache-Control": "no-store" },
  });
}

/** An OAuth error body (RFC 6749 §5.2). */
const oauthError = (
  status: number,
  error: string,
  description: string,
): Response =>
  noStore(Response.json({ error, error_description: description }, { status }));

/** The redirect back to the client with `params` and `iss` (RFC 9207). */
function back(
  redirect: string,
  params: Readonly<Record<string, string | null>>,
  iss: string,
): string {
  const url = new URL(redirect);
  for (const [key, value] of Object.entries(params))
    if (value !== null) url.searchParams.set(key, value);
  url.searchParams.set("iss", iss);
  return url.toString();
}

/**
 * Before the redirect is trusted, an error can't go back to the client: web's consent page shows it,
 * by code only (nothing a stranger's document said).
 */
const shown = (error: "invalid_client" | "invalid_request"): Response =>
  redirectTo("/connect?error=" + error, 303);

/** GET /.well-known/oauth-authorization-server. */
function metadata(env: Env): Response {
  const issuer = issuerOf(env);
  return Response.json({
    issuer,
    authorization_endpoint: issuer + "/oauth/authorize",
    token_endpoint: issuer + "/oauth/token",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint: issuer + "/oauth/revoke",
    revocation_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    scopes_supported: ConnectorOps.SCOPES,
  });
}

/** GET /oauth/authorize: check the request against the client's document, then web's consent page. */
async function authorize(
  access: FlowAccess,
  request: Request,
): Promise<Response> {
  const { env, now } = access;
  const q = new URL(request.url).searchParams;
  const client = await clientOf(q.get("client_id") ?? "", now);
  if (typeof client === "string") {
    console.warn("oauth authorize: " + client);
    return shown("invalid_client");
  }
  const asked = q.get("redirect_uri");
  const redirect =
    asked ??
    (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
  if (
    redirect === undefined ||
    !usableRedirect(redirect) ||
    !redirectListed(client, redirect)
  )
    return shown("invalid_request");
  // From here the redirect is trusted: errors go back to the client.
  const iss = issuerOf(env);
  const state = q.get("state");
  const fail = (error: string, description: string): Response =>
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
  const resource = ConnectorOps.mcpResource(env);
  const named = q.get("resource");
  if (named !== null && !ConnectorOps.namesMcp(env, named))
    return fail("invalid_target", "resource must be " + resource);
  const wanted = (q.get("scope") ?? "mcp").split(" ").filter((s) => s !== "");
  if (wanted.some((s) => !ConnectorOps.SCOPES.includes(s)))
    return fail(
      "invalid_scope",
      "scopes githost grants: " + ConnectorOps.SCOPES.join(", "),
    );
  const sealed: SealedRequest = {
    clientId: client.id,
    clientName: client.name,
    redirectUri: redirect,
    scopes: [...new Set(["mcp", ...wanted])],
    resource,
    challenge,
    state,
  };
  const req = await seal(
    env.AUTH_SEAL_KEYS,
    REQUEST_SEAL,
    { ...sealed },
    REQUEST_MS,
    now,
  );
  return redirectTo("/connect?" + new URLSearchParams({ req }).toString(), 303);
}

async function form(request: Request): Promise<URLSearchParams | undefined> {
  const type = request.headers.get("Content-Type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded")) return undefined;
  const body = await request.text();
  return body.length > MAX_FORM ? undefined : new URLSearchParams(body);
}

/** POST /oauth/token: a code or a refresh token for the next pair, at the person it names (1). */
async function token(access: FlowAccess, request: Request): Promise<Response> {
  const { env } = access;
  const fields = await form(request);
  if (fields === undefined)
    return oauthError(
      400,
      "invalid_request",
      "send application/x-www-form-urlencoded, at most 10 KB",
    );
  const grant = fields.get("grant_type");
  if (grant !== "authorization_code" && grant !== "refresh_token")
    return oauthError(
      400,
      "unsupported_grant_type",
      "grant_type: authorization_code or refresh_token",
    );
  const resource = ConnectorOps.mcpResource(env);
  const named = fields.get("resource");
  if (named !== null && !ConnectorOps.namesMcp(env, named))
    return oauthError(400, "invalid_target", "resource must be " + resource);
  const clientId = fields.get("client_id") ?? "";
  if (clientId === "")
    return oauthError(400, "invalid_request", "client_id is required");
  const presented =
    fields.get(grant === "authorization_code" ? "code" : "refresh_token") ?? "";
  const parsed = Credential.parse(presented);
  const unknown =
    grant === "authorization_code" ? "unknown code" : "unknown refresh token";
  if (
    parsed === undefined ||
    parsed.kind !== (grant === "authorization_code" ? "c" : "r")
  )
    return oauthError(400, "invalid_grant", unknown);
  try {
    const tokens = await ConnectorClient.exchangeConnectorToken(
      { AccountDomain: env.AccountDomain, token: presented },
      { accountId: parsed.accountId },
      grant === "authorization_code"
        ? {
            grantType: grant,
            clientId,
            redirectUri: fields.get("redirect_uri") ?? "",
            codeVerifier: fields.get("code_verifier") ?? "",
          }
        : { grantType: grant, clientId },
    );
    return noStore(Response.json(tokens));
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    // The Account's own refusal names OAuth's error; anything else (no such account, a body it
    // wouldn't take) is a code or token githost doesn't know.
    return error.type === "invalid_grant" || error.type === "invalid_target"
      ? oauthError(400, error.type, error.message)
      : oauthError(400, "invalid_grant", unknown);
  }
}

/**
 * POST /oauth/revoke (RFC 7009): a client gives back its own access or refresh token, at the person
 * it names (1), which ends its connection. `token_type_hint` is a hint, and githost reads the kind
 * from the token. Answers 200 whether or not githost knew the token, so nobody learns which tokens
 * exist; another client's token is refused with invalid_client and stands.
 */
async function revoke(access: FlowAccess, request: Request): Promise<Response> {
  const { env } = access;
  const fields = await form(request);
  if (fields === undefined)
    return oauthError(
      400,
      "invalid_request",
      "send application/x-www-form-urlencoded, at most 10 KB",
    );
  const presented = fields.get("token") ?? "";
  if (presented === "")
    return oauthError(400, "invalid_request", "token is required");
  const clientId = fields.get("client_id") ?? "";
  if (clientId === "")
    return oauthError(400, "invalid_request", "client_id is required");
  const done = noStore(new Response(null, { status: 200 }));
  const parsed = Credential.parse(presented);
  if (parsed === undefined || (parsed.kind !== "u" && parsed.kind !== "r"))
    return done;
  try {
    await ConnectorClient.revokeConnectorToken(
      { AccountDomain: env.AccountDomain, token: presented },
      { accountId: parsed.accountId },
      { clientId },
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    if (error.type === "invalid_client")
      return oauthError(401, "invalid_client", error.message);
    // No such account, or one that took nothing: a token githost doesn't know.
  }
  return done;
}

export type { SealedRequest };
export { REQUEST_SEAL, authorize, back, issuerOf, metadata, revoke, token };
