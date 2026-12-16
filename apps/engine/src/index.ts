// The engine Worker (config/workers.ts; program design/repo-packs.md): EngineDomain, which fronts
// each repository's Container; RunnerDomain, each CI dispatch's runner Container; ContainerDomain,
// each agent's; EngineEgress, RunnerEgress, ContainerEgress and KeyDoor, what those Containers' calls out reach; and the default entry,
// EngineService, which repo calls for streams and storage. It binds nothing in the platform.
import { WorkerEntrypoint } from "cloudflare:workers";
import { importIssuerKeys } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { agentEgress } from "./agent-egress.ts";
import * as AgentKeys from "./agent-keys.ts";
import type * as AgentGithost from "./agent-githost.ts";
import type { EngineEnv } from "./cloudflare.ts";
import { type KeyDoorProps, githostOf } from "./container-domain.ts";
import { egress } from "./egress.ts";
import { engineSecrets } from "./engine-domain.ts";
import {
  logDeleteRoute,
  logGetRoute,
  logPartsRoute,
  logRangeRoute,
} from "./logs.ts";
import { egressSend, keyEgress } from "./key-egress.ts";
import { runnerEgress } from "./runner-egress.ts";
import { logPutRoute, packsRoute, putRoute } from "./service.ts";

export { EngineDomain } from "./engine-domain.ts";
export { ContainerDomain } from "./container-domain.ts";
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

/**
 * An agent's Container's HTTPS calls to one host its saved keys go to (key-egress.ts): a stand-in becomes
 * the key if githost says so now, and the key is starred out of the answer. Registered by ContainerDomain
 * for each such host as the Container starts; the props are its, never anything the Container says.
 */
export class KeyDoor extends WorkerEntrypoint<
  EngineEnv,
  Partial<KeyDoorProps>
> {
  override async fetch(req: Request): Promise<Response> {
    const { of, who, host, standIns } = this.ctx.props;
    const opens = this.env.KEYS_PRIVATE_KEYS;
    if (
      of === undefined ||
      who === undefined ||
      host === undefined ||
      standIns === undefined ||
      opens === undefined
    ) {
      await req.body?.cancel();
      return new Response("githost: no container calls this", { status: 403 });
    }
    const githost = githostOf(this.env);
    return await keyEgress(req, {
      who,
      host,
      standIns,
      opens,
      ask: (question) => AgentKeys.askUse(githost, of, question),
      send: egressSend,
      sized: (bytes) => new FixedLengthStream(bytes),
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
