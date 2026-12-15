// repo's service scope (backend-service): RepoService, what the fronts call when no Domain is
// addressed by the path. Each aspect's service routes are dispatched by their first segment;
// routes.ts's SERVICE_ROUTES lists them with what each accepts and its bound.
import type { MessageBatch } from "@cloudflare/workers-types";
import { WorkerEntrypoint } from "cloudflare:workers";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "./cloudflare.ts";
import { routeCodeService } from "./code/code-service.ts";
import { routeGitService } from "./git/git-service.ts";
import { engineFromEnv, type EnginePort } from "./packs/engine-port.ts";
import * as PackJobs from "./packs/jobs-queue.ts";
import { portsFromEnv } from "./repo/ports.ts";
import { routeReposService } from "./repo/repo-service.ts";
import type * as Tenant from "./repo/tenant-port.ts";

/** What service routes call beyond env's bindings: the Worker's own, unless a test gives fakes. */
interface ServicePorts {
  readonly engine: EnginePort;
  readonly tenant: Tenant.Port;
}

async function routeService(
  routing: Routing<Env>,
  ports: ServicePorts,
): Promise<Response> {
  const [segment, path] = nextPathSegment(routing.path);
  switch (segment) {
    case "code":
      return await routeCodeService({ ...routing, path }, ports.engine);
    case "git":
      return await routeGitService({ ...routing, path }, ports.engine);
    case "repos":
      return await routeReposService({ ...routing, path }, ports.tenant);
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
 * `ports`: the engine's clients and the Tenant's, the Worker's own unless a test gives fakes.
 */
async function handleRepoService(
  request: Request,
  env: Env,
  ports: Partial<ServicePorts> = {},
): Promise<Response> {
  const url = new URL(request.url);
  try {
    return await routeService(
      { env, url, path: url.pathname, request },
      {
        engine: ports.engine ?? engineFromEnv(),
        tenant: ports.tenant ?? portsFromEnv(env).tenant,
      },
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

  /** The queues repo consumes (routes.ts's CONSUMERS), by name. */
  override async queue(batch: MessageBatch<unknown>): Promise<void> {
    switch (batch.queue) {
      case "githost-pack-jobs":
        return await PackJobs.processBatch(this.env, batch);
      default:
        console.warn("repo: no consumer for queue " + batch.queue);
    }
  }
}

export type { ServicePorts };
export { RepoService, handleRepoService };
