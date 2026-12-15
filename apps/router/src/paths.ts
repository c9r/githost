// Where a request on githost.ai's host goes (program system-design.md, "router"): git's smart HTTP
// paths are infix (`/<owner>/<repo>.git/info/refs`), so no zone route can split them from the
// pages at `/<owner>/<repo>`, and the router does. Pure: a path and method in, a Worker out.
import { apexOwner } from "../../../config/workers.ts";

/** A Worker the router sends to. */
export type Destination = "web" | "git" | "api" | "mcp" | "auth";

/** The Workers a local build also binds, reached only where bound. */
export type LocalOnly = "api" | "mcp" | "auth";

/** `/<name>.git/…` (acceptance/<name>) or `/<owner>/<name>.git/…`, `.git` optional. */
const GIT_PATH =
  /^\/[^/]+(?:\/[^/]+)?\/(?:info\/refs|git-upload-pack|git-receive-pack)$/;

/** The acceptance interface's three endpoints; other `/acceptance/…` paths are the acceptance org's pages and repositories. */
const ACCEPTANCE_LOG = /^\/acceptance\/repos\/[^/]+\/log$/;

export function isAcceptanceApi(method: string, path: string): boolean {
  return (
    (method === "POST" &&
      (path === "/acceptance/agents" || path === "/acceptance/repos")) ||
    (method === "GET" && ACCEPTANCE_LOG.test(path))
  );
}

export function isGitPath(path: string): boolean {
  return GIT_PATH.test(path);
}

/**
 * Paths that are api's, mcp's or auth's: on their own hostnames, or auth's own routes, in
 * production, so the router reaches them only where it binds them (a local build, one host and
 * port for the battery, gh and sign-in). auth's are config/workers.ts's apex prefixes, the same
 * list its production routes come from.
 */
function localOnly(method: string, path: string): LocalOnly | undefined {
  if (apexOwner(path) === "auth") return "auth";
  if (path === "/mcp" || path === "/.well-known/oauth-protected-resource/mcp")
    return "mcp";
  if (path === "/api" || path.startsWith("/api/")) return "api";
  if (isAcceptanceApi(method, path)) return "api";
  return undefined;
}

/**
 * The Worker a request goes to: git's paths to git; api's, mcp's and auth's to them when they're
 * bound (`bound` names those that are); everything else is a page, web's.
 */
export function destinationOf(
  method: string,
  path: string,
  bound: ReadonlySet<LocalOnly>,
): Destination {
  if (isGitPath(path)) return "git";
  const other = localOnly(method, path);
  if (other !== undefined && bound.has(other)) return other;
  return "web";
}

/**
 * Where a request to `www.<host>` goes instead: the same path and query on `<host>`, by a
 * permanent redirect. undefined for any other host. The router holds both custom domains, so the
 * redirect is code here, tested, not a dashboard rule.
 */
export function apexLocation(url: URL): string | undefined {
  if (!url.hostname.startsWith("www.")) return undefined;
  const apex = new URL(url.href);
  apex.hostname = url.hostname.slice("www.".length);
  return apex.href;
}
