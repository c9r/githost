// The engine calls repo's service scope makes (engine.ts's EngineDomainClient and
// EngineServiceClient), as a port: RepoService takes the Worker's own, and a test gives fakes that
// replay apps/engine/test/fixtures. The engine's typed clients are plat-pack's (apps/engine); until
// they land, the Worker's own port answers 503, so a fetch the stored packs can't serve and every
// push fail plainly rather than half-work.
import type {
  EngineDomainClient,
  EngineServiceClient,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";

/** What RepoService calls the engine for: the git paths' calls. */
interface EnginePort {
  readonly domain: Pick<EngineDomainClient, "receivePack" | "uploadPack">;
  readonly service: Pick<EngineServiceClient, "concat" | "tmp">;
}

const unavailable = (): never => {
  throw new HttpError({
    status: 503,
    type: "engine-unavailable",
    message: "The engine's client hasn't landed in this build",
  });
};

/** The Worker's own engine port. */
function engineFromEnv(): EnginePort {
  return {
    domain: {
      receivePack: async () => unavailable(),
      uploadPack: async () => unavailable(),
    },
    service: {
      concat: async () => unavailable(),
      tmp: async () => unavailable(),
    },
  };
}

export type { EnginePort };
export { engineFromEnv };
