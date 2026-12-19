// repo's service scope (backend-service): RepoService, what the fronts call when no Domain is
// addressed by the path. Each aspect's service routes are dispatched by their first segment;
// routes.ts's SERVICE_ROUTES lists them with what each accepts and its bound.
import type { MessageBatch } from "@cloudflare/workers-types";
import { WorkerEntrypoint } from "cloudflare:workers";
import { engineDomain, engineService } from "@githost/engine/client";
import type { DomainResponse, DomainStub } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { queueNamed } from "@githost/lib/queue-name";
import { nextPathSegment, type Routing } from "@githost/lib/routing";
import type { Env } from "./cloudflare.ts";
import {
  routeCiService,
  type LogGet,
  type LogPut,
  type LogsZip,
} from "./ci/ci-service.ts";
import { routeCodeService } from "./code/code-service.ts";
import { routeGitService } from "./git/git-service.ts";
import { engineFromEnv, type EnginePort } from "./packs/engine-port.ts";
import * as Dead from "./dead/dead-queue.ts";
import * as PackJobs from "./packs/jobs-queue.ts";
import * as HookDeliveries from "./webhooks/webhooks-queue.ts";
import { routeReadsService } from "./reads/reads-service.ts";
import { routeRankService } from "./rank/rank-service.ts";
import { factStoresOf, type FactStores } from "./fact-stores.ts";
import { portsFromEnv } from "./repo/ports.ts";
import { routeForksService } from "./forks/forks-service.ts";
import { routeExportService } from "./export/export-service.ts";
import { routeRestoreService } from "./export/restore-service.ts";
import { routeProjectsService } from "./projects/projects-service.ts";
import { routeImportsService } from "./imports/imports-service.ts";
import type * as ForksPort from "./forks/forks-port.ts";
import { routeReposService } from "./repo/repo-service.ts";
import { answerBeacon, BEACON_PATH } from "./repo/beacon.ts";
import { reads } from "@githost/directory/d1";
import type * as Tenant from "./repo/tenant-port.ts";
import { hooksService, type HooksService } from "@githost/hooks/client";

/** What service routes call beyond env's bindings: the Worker's own, unless a test gives fakes. */
interface ServicePorts {
  readonly engine: EnginePort;
  /** The hooks leaf, for a push's hooks (git-service.ts): env's HooksService. */
  readonly hooks: HooksService;
  readonly tenant: Tenant.Port;
  /** The engine's log put, for a job's log (ci-service.ts). */
  readonly logPut: LogPut;
  /** The engine's whole-log get, for a job's log download (ci-service.ts). */
  readonly logGet: LogGet;
  /** EngineDomain's logs ZIP build, for a run's logs download (ci-service.ts). */
  readonly logsZip: LogsZip;
  /** This Worker's own entrypoint, for the merged reads' child (ctx.exports.RepoService). */
  readonly self: DomainStub;
  /** The network's ledger, for a fork's borrow (forks-service.ts). */
  readonly forks: ForksPort.Port;
  /** The visibility beacon (repo/beacon.ts): ctx.exports.Beacon, cached; a test's answers it here. */
  readonly beacon: DomainStub;
  /** The fact stores, for search's tree (fact-stores.ts): env's, unless a test stands in more. */
  readonly stores: FactStores;
}

async function routeService(
  routing: Routing<Env>,
  ports: ServicePorts,
): Promise<Response> {
  const [segment, path] = nextPathSegment(routing.path);
  switch (segment) {
    case "ci":
      return await routeCiService({ ...routing, path }, ports);
    case "code":
      return await routeCodeService({ ...routing, path }, ports.engine);
    case "git":
      return await routeGitService(
        { ...routing, path },
        ports.engine,
        ports.hooks,
      );
    case "reads":
      return await routeReadsService({ ...routing, path }, ports);
    case "rank":
      return await routeRankService({ ...routing, path }, ports);
    case "repos":
      return await routeReposService({ ...routing, path }, ports.tenant);
    case "forks":
      return await routeForksService({ ...routing, path }, ports);
    case "imports":
      return await routeImportsService({ ...routing, path }, ports.engine);
    case "export":
      return await routeExportService({ ...routing, path });
    case "restore":
      return await routeRestoreService({ ...routing, path });
    case "projects":
      return await routeProjectsService({ ...routing, path });
    case "-":
      // `/-/vis/:owner/:name`, the beacon: answered by its cached entrypoint, as it came.
      if (
        routing.request.method !== "GET" ||
        !BEACON_PATH.test(routing.url.pathname)
      )
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "Not Found",
        });
      return await relayBeacon(
        await ports.beacon.fetch(routing.url.toString()),
      );
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

/** The beacon's answer as it came: its body, and the headers a cache reads. */
async function relayBeacon(r: DomainResponse): Promise<Response> {
  const headers = new Headers();
  for (const h of ["content-type", "cache-control", "cache-tag"]) {
    const v = r.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  return new Response(await r.text(), { status: r.status, headers });
}

/**
 * One request in repo's service scope: errors become responses, and an unread body is drained.
 * `ports`: the engine's clients (its log put too) and the Tenant's, the Worker's own unless a test gives fakes; and
 * `self`, without which the reads' child runs in this same call (as a test has it).
 */
async function handleRepoService(
  request: Request,
  env: Env,
  ports: Partial<ServicePorts> = {},
): Promise<Response> {
  const url = new URL(request.url);
  const resolved: ServicePorts = {
    engine: ports.engine ?? engineFromEnv(),
    hooks: ports.hooks ?? hooksService(env.HooksService),
    tenant: ports.tenant ?? portsFromEnv(env).tenant,
    forks: ports.forks ?? portsFromEnv(env).forks,
    logPut:
      ports.logPut ??
      (async (access, req, log) => engineService.logPut(access, req, log)),
    logGet:
      ports.logGet ??
      (async (access, req) => engineService.logGet(access, req)),
    logsZip:
      ports.logsZip ??
      (async (access, req) => engineDomain.logsZip(access, req)),
    beacon: ports.beacon ?? {
      fetch: async (input, init) =>
        answerBeacon(new Request(input, init), {
          directory: reads(env.directory),
          repo: { RepoDomain: env.RepoDomain, token: undefined },
        }),
    },
    stores: ports.stores ?? factStoresOf(env),
    self: ports.self ?? {
      fetch: async (input, init) =>
        handleRepoService(new Request(input, init), env, resolved),
    },
  };
  try {
    return await routeService(
      { env, url, path: url.pathname, request },
      resolved,
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status === 500)
      console.error(error);
    return toHttpErrorResponse(error);
  } finally {
    if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
  }
}

/** The queues repo consumes, as the code names them; an instance's carry its prefix (queueNamed). */
const CONSUMED = [
  "githost-pack-jobs",
  "githost-hook-deliveries",
  "githost-dead",
] as const;

class RepoService extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    // Resolved only when the reads call their child: nothing else needs it.
    const ctx: unknown = this.ctx;
    return await handleRepoService(request, this.env, {
      beacon: {
        fetch: async (input, init) => {
          const beacon = exportOf(ctx, "Beacon");
          if (beacon === null)
            throw new Error("RepoService: no Beacon in ctx.exports");
          return beacon.fetch(input, init);
        },
      },
      self: {
        fetch: async (input, init) => {
          const self = selfOf(ctx);
          // Never in the same invocation here: the child's calls would count against this one's.
          if (self === null)
            throw new Error("RepoService: no RepoService in ctx.exports");
          return self.fetch(input, init);
        },
      },
    });
  }

  /** The queues repo consumes (routes.ts's CONSUMERS), by name. */
  override async queue(batch: MessageBatch<unknown>): Promise<void> {
    switch (queueNamed(batch.queue, CONSUMED)) {
      case "githost-pack-jobs":
        return await PackJobs.processBatch(this.env, batch);
      case "githost-hook-deliveries":
        return await HookDeliveries.processBatch(this.env, batch);
      case "githost-dead":
        return Dead.processBatch(batch);
      default:
        // Retried, so nothing is lost, and dead-lettered past the limit; returning would ack it.
        console.error("repo: no consumer for queue " + batch.queue);
        batch.retryAll();
    }
  }
}

function isFetcher(v: unknown): v is DomainStub {
  return (
    (typeof v === "object" || typeof v === "function") &&
    v !== null &&
    typeof Reflect.get(v, "fetch") === "function"
  );
}

/**
 * ctx.exports' RepoService, read with a check (as the gateway's loopback.ts): without GlobalProps,
 * workers-types types ctx.exports as {}. A call through it is a subrequest of its own, so the
 * reads' child gets its own budget. Null where the runtime gives no such export (index.ts must
 * export RepoService by name): only the reads fail then, never the rest of the service.
 */
function selfOf(ctx: unknown): DomainStub | null {
  return exportOf(ctx, "RepoService");
}

/** ctx.exports' entrypoint `name`, read with a check (selfOf). */
function exportOf(ctx: unknown, name: string): DomainStub | null {
  const exports: unknown =
    typeof ctx === "object" && ctx !== null
      ? Reflect.get(ctx, "exports")
      : undefined;
  if (typeof exports !== "object" || exports === null) return null;
  const v: unknown = Reflect.get(exports, name);
  const f: unknown =
    typeof v === "function" ? Reflect.apply(v, undefined, [{ props: {} }]) : v;
  return isFetcher(f) ? f : null;
}

export type { ServicePorts };
export { RepoService, handleRepoService };
