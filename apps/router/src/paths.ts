// Where a request on githost.ai's host goes (program system-design.md, "router"): git's smart HTTP
// paths are infix (`/<owner>/<repo>.git/info/refs`), so no zone route can split them from the
// pages at `/<owner>/<repo>`, and the router does. Pure: a path and method in, a Worker out.

/** A Worker the router sends to. */
export type Destination = "web" | "git" | "api" | "mcp";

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
 * Paths that are api's or mcp's: on their own hostnames in production, so the router reaches them
 * only where it binds them (a local build, one host and port for the battery and gh).
 */
function apiOrMcp(method: string, path: string): "api" | "mcp" | undefined {
  if (path === "/mcp" || path === "/.well-known/oauth-protected-resource/mcp")
    return "mcp";
  if (path === "/api" || path.startsWith("/api/")) return "api";
  if (isAcceptanceApi(method, path)) return "api";
  return undefined;
}

/**
 * The Worker a request goes to: git's paths to git; api's and mcp's to them when they're bound
 * (`elsewhere` names those that are); everything else is a page, web's.
 */
export function destinationOf(
  method: string,
  path: string,
  bound: ReadonlySet<"api" | "mcp">,
): Destination {
  if (isGitPath(path)) return "git";
  const other = apiOrMcp(method, path);
  if (other !== undefined && bound.has(other)) return other;
  return "web";
}
