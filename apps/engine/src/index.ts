// The engine Worker (config/workers.ts; program design/repo-packs.md): EngineDomain, which fronts
// each repository's Container; JobDomain, each CI job's Container; ContainerDomain, each agent's;
// EngineEgress, JobEgress, ContainerEgress and KeyDoor, what those Containers' calls out reach; and the default entry,
// EngineService, which repo calls for streams and storage. It binds nothing in the platform.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { agentEgress } from "./agent-egress.ts";
import * as AgentKeys from "./agent-keys.ts";
import type * as AgentGithost from "./agent-githost.ts";
import type { EngineEnv } from "./cloudflare.ts";
import { githostOf } from "./container-domain.ts";
import { egress } from "./egress.ts";
import { engineSecrets } from "./engine-domain.ts";
import {
  logDeleteRoute,
  logGetRoute,
  logPartsRoute,
  logRangeRoute,
} from "./logs.ts";
import { planRoute } from "./plan-route.ts";
import { mintReportClaims } from "./report-claims.ts";
import { type EgressJob, jobEgress } from "./runner-egress.ts";
import { egressSend, keyEgress } from "./key-egress.ts";
import { logPutRoute, packsRoute, putRoute } from "./service.ts";
import workflowWasm from "../build/workflow.wasm";

export { EngineDomain } from "./engine-domain.ts";
export { ContainerDomain } from "./container-domain.ts";
export { JobDomain } from "./job-domain.ts";
// Retired, exported for one more release (runner-domain.ts).
export { RunnerDomain } from "./runner-domain.ts";

/** What EngineDomain gives each Container start: the repository it serves. */
interface EgressProps {
  readonly repo?: string | undefined;
}

/** The Container's egress (egress.ts): one R2 call per request, under the call's egress token. */
export class EngineEgress extends WorkerEntrypoint<EngineEnv, EgressProps> {
  override fetch(req: Request): Promise<Response> {
    return egress(req, {
      packs: this.env.packs,
      secrets: engineSecrets(this.env.SERVICE_KEYS),
      repo: this.ctx.props.repo,
      uploads: {
        own: (repo, key, uploadId, until) =>
          this.env.EngineDomain.getByName(repo).ownUpload(key, uploadId, until),
        ended: (repo, uploadId) =>
          this.env.EngineDomain.getByName(repo).uploadEnded(uploadId),
      },
      now: Date.now(),
    });
  }
}

/** What a job's object gives its Container's start: the job it has to itself. */
interface JobEgressProps {
  readonly job?: EgressJob | undefined;
}

/** A job's Container's egress (runner-egress.ts): per request, one call to the public origin, and one to say it was accepted. */
export class JobEgress extends WorkerEntrypoint<EngineEnv, JobEgressProps> {
  override fetch(req: Request): Promise<Response> {
    return jobEgress(req, {
      job: this.ctx.props.job,
      gateway: this.env.RUNNER_GATEWAY,
      mint: (job) => mintReportClaims(this.env.SERVICE_KEYS, job),
      heard: async (job) => {
        await this.env.JobDomain.getByName(
          String(job.repoId) + "-" + String(job.jobId),
        ).heard();
      },
      send: (r) => fetch(r),
    });
  }
}

/** What ContainerDomain gives each Container start: whose it is. */
interface ContainerEgressProps {
  readonly of?: AgentGithost.Of | undefined;
}

/** An agent's Container's calls to gateway.internal (agent-egress.ts). */
export class ContainerEgress extends WorkerEntrypoint<
  EngineEnv,
  ContainerEgressProps
> {
  override async fetch(req: Request): Promise<Response> {
    try {
      const { of } = this.ctx.props;
      if (of === undefined)
        throw new HttpError({
          status: 403,
          message: "No container calls this",
        });
      return await agentEgress(req, {
        of,
        githost: githostOf(this.env),
        folders: this.env.folders,
        afterwards: (work) => {
          this.ctx.waitUntil(work);
        },
      });
    } catch (e) {
      return toHttpErrorResponse(e);
    }
  }
}

/** repo's seal on a planning call (routes.ts). */
const PLAN = { iss: ["repo"], purpose: "ci.plan" } as const;

/**
 * An agent's or a CI job's Container's HTTPS calls to one host its saved keys go to (key-egress.ts): a
 * stand-in becomes the key if githost says so now, and the key is starred out of the answer. Registered by
 * ContainerDomain or JobDomain for each such host as the Container starts; the props are theirs, never
 * anything the Container says.
 */
/** `req` to `url` made HTTPS, on the default port. */
function https(url: URL, req: Request): Request {
  const to = new URL(url);
  to.protocol = "https:";
  to.port = "";
  return new Request(to, req);
}

export class KeyDoor extends WorkerEntrypoint<
  EngineEnv,
  Partial<AgentKeys.KeyDoorProps>
> {
  override async fetch(req: Request): Promise<Response> {
    const { caller, host, standIns, upgrade } = this.ctx.props;
    const opens = this.env.KEYS_PRIVATE_KEYS;
    if (
      caller === undefined ||
      host === undefined ||
      standIns === undefined ||
      opens === undefined
    ) {
      await req.body?.cancel();
      return new Response("githost: no container calls this", { status: 403 });
    }
    // A door closed (a mirror's, after its push): the host is refused, since an intercept can't be removed.
    if (standIns.length === 0) {
      await req.body?.cancel();
      return new Response(
        `githost: this container's calls to ${host} are closed`,
        { status: 403 },
      );
    }
    const githost = githostOf(this.env);
    // The mirror's plain HTTP, on the same machine, goes on as HTTPS; nothing else is upgraded.
    const url = new URL(req.url);
    const sent =
      upgrade === true && url.protocol === "http:" ? https(url, req) : req;
    return await keyEgress(sent, {
      who: AgentKeys.whoOf(caller),
      host,
      standIns,
      opens,
      ask: (question) => AgentKeys.askUse(githost, caller, question),
      send: egressSend,
      sized: (bytes) => new FixedLengthStream(bytes),
    });
  }
}

/** EngineService: planning for repo (plan-route.ts), and streams and storage (service.ts: concat, tmp, delete, list, put; logs.ts: a CI log's put, range and get, and expired logs' delete. Imports' uploads are repo's, read back through EngineEgress). */
export default class EngineService extends WorkerEntrypoint<EngineEnv> {
  override async fetch(req: Request): Promise<Response> {
    try {
      const [, first, route] = new URL(req.url).pathname.split("/");
      if (
        (first !== "packs" && first !== "logs" && first !== "plan") ||
        route === undefined
      )
        throw new HttpError({ status: 404, message: "Not found" });
      if (req.method !== "POST")
        throw new HttpError({ status: 405, message: "POST only" });
      const keys = await importIssuerKeys(
        this.env.PRINCIPAL_PUBLIC_KEYS,
        this.env.SERVICE_PUBLIC_KEYS,
      );
      if (first === "plan") {
        requireService(
          await getAuthClaims(req, { keys, self: "engine" }),
          PLAN,
        );
        return await planRoute(route, req, workflowWasm);
      }
      if (first === "logs") {
        if (route === "put") {
          if (req.body === null)
            throw new HttpError({ status: 400, message: "No log" });
          return await logPutRoute(req.body, { packs: this.env.packs, keys });
        }
        if (route === "get")
          return await logGetRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        if (route === "range")
          return await logRangeRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        if (route === "parts")
          return await logPartsRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        if (route === "delete")
          return await logDeleteRoute(await req.json(), {
            packs: this.env.packs,
            keys,
          });
        throw new HttpError({ status: 404, message: "Not found" });
      }
      if (route === "put") {
        if (req.body === null)
          throw new HttpError({ status: 400, message: "No pack" });
        return await putRoute(req.body, { packs: this.env.packs, keys });
      }
      return await packsRoute(route, await req.json(), {
        packs: this.env.packs,
        keys,
      });
    } catch (e) {
      return toHttpErrorResponse(e);
    }
  }
}
