// mcp's service scope (backend-service): every public route is here, since none enters a Domain by
// its path; /mcp reaches SessionDomain through its client. routes.ts MCP_ROUTES lists them, with
// what each accepts and its bound.
import { boundedBindings } from "./transport/bounded.ts";
import { Budget, budgeted } from "@githost/lib/subrequest-budget";
import { mcpMaxSubrequests } from "./routes.ts";
import { WorkerEntrypoint } from "cloudflare:workers";
import { requestLine } from "./request-log.ts";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Bindings, Env } from "./cloudflare.ts";
import { getProtectedResource } from "./metadata/metadata.ts";
import { postMcp } from "./transport/transport-ops.ts";

type McpRouting = Routing<Bindings>;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * @route /mcp
 */
async function routeMcp(routing: McpRouting): Promise<Response> {
  if (!isPathEnd(routing.path)) return notFound();
  if (routing.request.method === "POST")
    return await postMcp(routing.env, routing.request, routing.url);
  // GET (an SSE stream) and DELETE (ending a session) aren't offered: plain JSON, sessions expire.
  return new Response(
    JSON.stringify({
      error:
        "githost's MCP server takes POST only (Streamable HTTP, JSON responses)",
    }),
    {
      status: 405,
      headers: { allow: "POST", "content-type": "application/json" },
    },
  );
}

/**
 * @route /.well-known
 */
function routeWellKnown(routing: McpRouting): Response {
  const [segment, path] = nextPathSegment(routing.path);
  if (segment !== "oauth-protected-resource") return notFound();
  const [rest, end] = nextPathSegment(path);
  if (!(rest === undefined || (rest === "mcp" && isPathEnd(end))))
    return notFound();
  if (routing.request.method !== "GET")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "use GET",
    });
  return getProtectedResource(routing.env, routing.url);
}

/**
 * @route /
 */
async function routeMcpService(routing: McpRouting): Promise<Response> {
  const [segment, path] = nextPathSegment(routing.path);
  switch (segment) {
    case "mcp":
      return await routeMcp({ ...routing, path });
    case ".well-known":
      return routeWellKnown({ ...routing, path });
    default:
      return notFound();
  }
}

/**
 * Where a request to one of the instance's subdomains (mcp.<host>, the address before /mcp moved to
 * the instance's own host) is answered: the same path there, a 308 so a POST stays a POST. undefined
 * for the address itself, for a local serve with no MCP_ORIGIN, and for any other host, which the
 * transport refuses as before.
 */
function movedTo(env: Bindings, url: URL): string | undefined {
  const origin = env.MCP_ORIGIN.trim().replace(/\/+$/, "");
  if (origin === "") return undefined;
  const own = new URL(origin);
  if (url.host === own.host || !url.hostname.endsWith("." + own.hostname))
    return undefined;
  return own.origin + url.pathname + url.search;
}

/**
 * One request to mcp's host, `env` its bindings: what the entrypoint runs, and what tests call. mcp
 * shares the web app's origin and its session cookie, so no answer may be read as a page: each is
 * JSON or an event stream (an app's HTML view travels inside JSON-RPC), and each says nosniff.
 */
async function handleMcpRequest(
  request: Request,
  env: Bindings,
): Promise<Response> {
  const answer = await answerMcp(request, env);
  const out = new Response(answer.body, answer);
  out.headers.set("x-content-type-options", "nosniff");
  console.log(JSON.stringify(requestLine(request, out.status)));
  return out;
}

async function answerMcp(request: Request, env: Bindings): Promise<Response> {
  const url = new URL(request.url);
  const moved = movedTo(env, url);
  if (moved !== undefined) return Response.redirect(moved, 308);
  try {
    // Every answer a tool reads from another Domain is capped at 8 MiB (bounded.ts).
    return await routeMcpService({
      // Every call that leaves the Worker counts, and the one past the most any route declares
      // throws instead of being made, in every mode (main's enforced budget).
      env: budgeted(boundedBindings(env), new Budget(mcpMaxSubrequests())),
      url,
      path: url.pathname,
      request,
    });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status === 500)
      console.error(error);
    return toHttpErrorResponse(error);
  } finally {
    // An unread body holds resources whether the route answered or threw.
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
  }
}

class McpService extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    return await handleMcpRequest(request, this.env);
  }
}

export { McpService, handleMcpRequest };
