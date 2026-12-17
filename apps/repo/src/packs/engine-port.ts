// The engine calls repo's service scope makes (engine.ts's EngineDomainClient and
// EngineServiceClient), as a port: RepoService takes the Worker's own, plat-pack's typed clients
// (@githost/engine/client), and a test gives fakes that replay apps/engine/test/fixtures.
import type {
  EngineDomainClient,
  EngineReaderClient,
  EngineServiceClient,
} from "@githost/engine/contract";
import {
  engineDomain,
  engineReader,
  engineService,
} from "@githost/engine/client";

/** What RepoService calls the engine for: the git paths' calls, and /code's streamed reads. */
interface EnginePort {
  readonly domain: Pick<
    EngineDomainClient,
    "receivePack" | "uploadPack" | "tail" | "follow" | "code" | "importPack"
  >;
  readonly service: Pick<EngineServiceClient, "concat">;
  /** The readers, which build fetches for any repository (git/readers.ts). */
  readonly reader: EngineReaderClient;
}

/** The Worker's own engine port: EngineDomain addressed by each grant's repository, and EngineService. */
function engineFromEnv(): EnginePort {
  return { domain: engineDomain, service: engineService, reader: engineReader };
}

export type { EnginePort };
export { engineFromEnv };
