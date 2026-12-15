// The engine Worker (config/workers.ts; program design/repo-packs.md): EngineDomain, which fronts
// each repository's Container; EngineEgress, the Container's only way out; and the default entry,
// EngineService, which repo calls for streams and storage. It binds nothing in the platform.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { EngineEnv } from "./cloudflare.ts";
import { egress } from "./egress.ts";
import { engineSecrets } from "./engine-domain.ts";

export { EngineDomain } from "./engine-domain.ts";

const NOT_PORTED = "githost-engine: this part isn't ported yet\n";

/** The CI runner's Domain: its port comes with the runner's queue (design/runner-queue.md). */
export class RunnerDomain extends DurableObject<EngineEnv> {
  override fetch(): Response {
    return new Response(NOT_PORTED, { status: 503 });
  }
}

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
      now: Date.now(),
    });
  }
}

/** EngineService: streams and storage for repo (concat, tmp, delete, list, imports). */
export default class EngineService extends WorkerEntrypoint<EngineEnv> {
  override fetch(): Response {
    return new Response(NOT_PORTED, { status: 503 });
  }
}
