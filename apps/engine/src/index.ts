// The engine Worker (config/workers.ts; program design/repo-packs.md): EngineDomain, which fronts
// each repository's Container; RunnerDomain, each CI dispatch's runner Container; EngineEgress and
// RunnerEgress, those Containers' only ways out; and the default entry,
// EngineService, which repo calls for streams and storage. It binds nothing in the platform.
import { WorkerEntrypoint } from "cloudflare:workers";
import { importIssuerKeys } from "@githost/lib/claims";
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
import { runnerEgress } from "./runner-egress.ts";
import { logPutRoute, packsRoute, putRoute } from "./service.ts";

export { EngineDomain } from "./engine-domain.ts";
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

/** EngineService: streams and storage for repo (service.ts: concat, tmp, delete, list, put; logs.ts: a CI log's put, range and get, and expired logs' delete. Imports' uploads are repo's, read back through EngineEgress). */
export default class EngineService extends WorkerEntrypoint<EngineEnv> {
  override async fetch(req: Request): Promise<Response> {
    try {
      const [, first, route] = new URL(req.url).pathname.split("/");
      if ((first !== "packs" && first !== "logs") || route === undefined)
        throw new HttpError({ status: 404, message: "Not found" });
      if (req.method !== "POST")
        throw new HttpError({ status: 405, message: "POST only" });
      const keys = await importIssuerKeys(
        this.env.PRINCIPAL_PUBLIC_KEYS,
        this.env.SERVICE_PUBLIC_KEYS,
      );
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
