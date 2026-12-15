// api's service scope (backend-service): every route is here, since api defines no Domain. The
// acceptance interface's three (acceptance/) and an administrator's sign-in links (admin/). The
// REST v3 and GraphQL surfaces come later, through @githost/rest's compositions. routes.ts
// API_ROUTES lists them, with what each accepts and its bound.
import { WorkerEntrypoint } from "cloudflare:workers";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import * as Acceptance from "./acceptance/acceptance.ts";
import * as AcceptanceOps from "./acceptance/acceptance-ops.ts";
import * as AdminOps from "./admin/admin-ops.ts";
import type { Bindings, Env } from "./cloudflare.ts";

type ApiRouting = Routing<Bindings>;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

const notAllowed = (): never => {
  throw new HttpError({
    status: 405,
    type: "method",
    message: "Method Not Allowed",
  });
};

/** The request's id, for the callees' logs. */
function ridOf(request: Request): string {
  return request.headers.get("cf-ray") ?? crypto.randomUUID();
}

/** Which acceptance endpoint a path and method name, if any: matched before the token is read. */
type AcceptanceEndpoint =
  | { readonly kind: "agents" }
  | { readonly kind: "repos" }
  | { readonly kind: "log"; readonly name: string };

function acceptanceEndpoint(
  method: string,
  path: string,
): AcceptanceEndpoint | undefined {
  const [first, rest] = nextPathSegment(path);
  if (first === "agents" && isPathEnd(rest) && method === "POST")
    return { kind: "agents" };
  if (first !== "repos") return undefined;
  if (isPathEnd(rest)) return method === "POST" ? { kind: "repos" } : undefined;
  const [name, tail] = nextPathSegment(rest);
  const [log, end] = nextPathSegment(tail);
  return name !== undefined &&
    name !== "" &&
    log === "log" &&
    isPathEnd(end) &&
    method === "GET"
    ? { kind: "log", name }
    : undefined;
}

/**
 * @route /acceptance
 */
async function routeAcceptance(routing: ApiRouting): Promise<Response> {
  const { env, request } = routing;
  const endpoint = acceptanceEndpoint(request.method, routing.path);
  if (endpoint === undefined) return Acceptance.refuse(404, "not found");
  // An instance that didn't ask for the interface doesn't have it: no door, not a locked one.
  const token = env.ACCEPTANCE_TOKEN ?? "";
  if (token === "") return Acceptance.refuse(404, "not found");
  if (
    !(await Acceptance.isAcceptanceAdmin(
      request.headers.get("authorization"),
      token,
    ))
  )
    return Acceptance.refuse(401, "unauthorized");
  const call: AcceptanceOps.AcceptanceCall = {
    env,
    url: routing.url,
    request,
    rid: ridOf(request),
    now: Date.now(),
  };
  switch (endpoint.kind) {
    case "agents":
      return await AcceptanceOps.postAgents(call);
    case "repos":
      return await AcceptanceOps.postRepos(call);
    case "log":
      return await AcceptanceOps.getLog(call, endpoint.name);
  }
}

/**
 * @route /api/admin/signin/links
 */
async function routeSignInLinks(routing: ApiRouting): Promise<Response> {
  const call: AdminOps.AdminCall = {
    env: routing.env,
    request: routing.request,
  };
  const method = routing.request.method;
  if (isPathEnd(routing.path))
    return method === "POST"
      ? await AdminOps.postSignInLink(call)
      : notAllowed();
  const [login, end] = nextPathSegment(routing.path);
  if (login === undefined || login === "" || !isPathEnd(end)) return notFound();
  return method === "DELETE"
    ? await AdminOps.deleteSignInLinkOf(call, login)
    : notAllowed();
}

/**
 * @route /api
 */
async function routeApi(routing: ApiRouting): Promise<Response> {
  const [admin, p1] = nextPathSegment(routing.path);
  const [signin, p2] = nextPathSegment(p1);
  const [links, path] = nextPathSegment(p2);
  if (admin === "admin" && signin === "signin" && links === "links")
    return await routeSignInLinks({ ...routing, path });
  return notFound();
}

/**
 * @route /
 */
async function routeApiService(routing: ApiRouting): Promise<Response> {
  const [segment, path] = nextPathSegment(routing.path);
  switch (segment) {
    case "acceptance":
      return await routeAcceptance({ ...routing, path });
    case "api":
      return await routeApi({ ...routing, path });
    default:
      return notFound();
  }
}

/** One request to api's host, `env` its bindings: what the entrypoint runs, and what tests call. */
async function handleApiRequest(
  request: Request,
  env: Bindings,
): Promise<Response> {
  const url = new URL(request.url);
  try {
    return await routeApiService({ env, url, path: url.pathname, request });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status === 500)
      console.error(error);
    return toHttpErrorResponse(error);
  } finally {
    // An unread body holds resources whether the route answered or threw.
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
  }
}

class ApiService extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    return await handleApiRequest(request, this.env);
  }
}

export { ApiService, handleApiRequest };
