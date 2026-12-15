// repo's service scope (backend-service): RepoService, what the fronts call when no Domain is
// addressed by the path. Each aspect's service routes are dispatched by their first segment;
// routes.ts's SERVICE_ROUTES lists them with what each accepts and its bound.
import { WorkerEntrypoint } from "cloudflare:workers";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "./cloudflare.ts";
import { routeGitService } from "./git/git-service.ts";
import { engineFromEnv, type EnginePort } from "./packs/engine-port.ts";

async function routeService(
  routing: Routing<Env>,
  engine: EnginePort,
): Promise<Response> {
  const [segment, path] = nextPathSegment(routing.path);
  switch (segment) {
    case "git":
      return await routeGitService({ ...routing, path }, engine);
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

/**
 * One request in repo's service scope: errors become responses, and an unread body is drained.
 * `engine`: the engine's clients, the Worker's own unless a test gives fakes.
 */
async function handleRepoService(
  request: Request,
  env: Env,
  engine: EnginePort = engineFromEnv(),
): Promise<Response> {
  const url = new URL(request.url);
  try {
    return await routeService(
      { env, url, path: url.pathname, request },
      engine,
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status === 500)
      console.error(error);
    return toHttpErrorResponse(error);
  } finally {
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
  }
}

class RepoService extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    return await handleRepoService(request, this.env);
  }
}

export { RepoService, handleRepoService };
