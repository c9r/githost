// The engine Worker (config/workers.ts; program design/repo-packs.md): EngineDomain, which fronts
// each repository's Container; RunnerDomain, each CI dispatch's runner Container; EngineEgress and
// RunnerEgress, those Containers' only ways out; and the default entry,
// EngineService, which repo calls for streams and storage. It binds nothing in the platform.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import type { EngineEnv } from "./cloudflare.ts";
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
import { type EgressJob, jobEgress, runnerEgress } from "./runner-egress.ts";
import { logPutRoute, packsRoute, putRoute } from "./service.ts";
import workflowWasm from "../build/workflow.wasm";

export { EngineDomain } from "./engine-domain.ts";
export { JobDomain } from "./job-domain.ts";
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

/** What RunnerDomain gives each Container start: the dispatch it serves. */
interface RunnerEgressProps {
  readonly dispatch?: string | undefined;
}

/** A runner Container's egress (runner-egress.ts): per request, one call to the public origin, and one to say it was accepted. */
export class RunnerEgress extends WorkerEntrypoint<
  EngineEnv,
  RunnerEgressProps
> {
  override fetch(req: Request): Promise<Response> {
    return runnerEgress(req, {
      dispatch: this.ctx.props.dispatch,
      gateway: this.env.RUNNER_GATEWAY,
      heard: async (dispatch) => {
        await this.env.RunnerDomain.getByName(dispatch).heard();
      },
      send: (r) => fetch(r),
    });
  }
}

/** What a job's object gives its Container's start: the job it has to itself. */
interface JobEgressProps {
  readonly job?: EgressJob | undefined;
}

/** The egress of a Container with one job to itself (runner-egress.ts): per request, one call to the public origin, and one to say it was accepted. */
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

/** repo's seal on a planning call (routes.ts). */
const PLAN = { iss: ["repo"], purpose: "ci.plan" } as const;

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
