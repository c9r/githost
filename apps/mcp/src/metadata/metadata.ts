// The protected resource's metadata (RFC 9728), served by mcp on its own host (system-design.md:
// auth serves only the authorization server's metadata). Its shape is the gateway's
// (apps/gateway/src/oauth/oauth.ts): the resource is mcp's canonical URL, and the authorization
// server is auth's, on the apex (PUBLIC_ORIGIN), where its `/oauth/*` and
// `/.well-known/oauth-authorization-server` routes are.
import type { Env } from "../cloudflare.ts";

/** The scopes githost grants: the connector's tools, and a refresh token. */
const SCOPES: readonly string[] = ["mcp", "offline_access"];

type OriginEnv = Pick<Env, "PUBLIC_ORIGIN" | "MCP_ORIGIN">;

/** A configured origin without its trailing slash, or `fallback` when unset. */
function configured(value: string, fallback: string): string {
  const v = value.trim().replace(/\/+$/, "");
  return v === "" ? fallback : v;
}

/**
 * mcp's origin for this request: MCP_ORIGIN, or the request's. mcp also answers at mcp.<host>, its
 * first address, which enrolled agents and connectors still use: there it's that origin, so each
 * address's metadata and 401 name it, and a client never follows a redirect across hosts (which
 * drops its Authorization header).
 */
function mcpOrigin(env: OriginEnv, url: URL): string {
  const own = configured(env.MCP_ORIGIN, url.origin);
  return url.host === "mcp." + new URL(own).host ? url.origin : own;
}

/** The public origin (the apex): PUBLIC_ORIGIN, or the request's. */
function publicOrigin(env: OriginEnv, url: URL): string {
  return configured(env.PUBLIC_ORIGIN, url.origin);
}

/** /mcp's canonical URL: the one resource githost grants, with no trailing slash. */
function mcpResource(env: OriginEnv, url: URL): string {
  return mcpOrigin(env, url) + "/mcp";
}

/** The metadata's URL, for /mcp's 401 (`resource_metadata`). */
function resourceMetadataUrl(env: OriginEnv, url: URL): string {
  return mcpOrigin(env, url) + "/.well-known/oauth-protected-resource/mcp";
}

/** The WWW-Authenticate value of /mcp's 401: claude.ai starts its OAuth flow only from one. */
function wwwAuthenticate(env: OriginEnv, url: URL): string {
  return (
    'Bearer realm="githost", resource_metadata="' +
    resourceMetadataUrl(env, url) +
    '", scope="mcp"'
  );
}

/** The metadata document. */
interface ProtectedResource {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly scopes_supported: readonly string[];
  readonly bearer_methods_supported: readonly string[];
  readonly resource_name: string;
}

function protectedResource(env: OriginEnv, url: URL): ProtectedResource {
  return {
    resource: mcpResource(env, url),
    authorization_servers: [publicOrigin(env, url)],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "githost",
  };
}

/**
 * @route GET /.well-known/oauth-protected-resource[/mcp]
 */
function getProtectedResource(env: OriginEnv, url: URL): Response {
  return new Response(JSON.stringify(protectedResource(env, url)), {
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

export type { ProtectedResource };
export {
  SCOPES,
  getProtectedResource,
  mcpResource,
  protectedResource,
  publicOrigin,
  resourceMetadataUrl,
  wwwAuthenticate,
};
