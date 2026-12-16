// What an agent's container starts as (container-domain.ts).
import type { ContainerStartupOptions } from "@cloudflare/workers-types";

/** The host the container calls (GITHOST_GATEWAY), which agent-egress.ts answers. */
const GATEWAY_HOST = "gateway.internal";

/** Half a vCPU, 4 GiB, 8 GB disk: what Claude Code asks for at least (program hosted.md). */
const AGENT_INSTANCE = "standard-1";

/** What an agent's container starts with (crates/githostd/Dockerfile): nothing that's a secret. */
function agentStart(
  image: string | undefined,
  origin: string,
  claude: "key" | "token",
): ContainerStartupOptions {
  return {
    ...(image !== undefined ? { image } : {}),
    instance: AGENT_INSTANCE,
    env: {
      GITHOST_URL: origin,
      GITHOST_GATEWAY: "http://" + GATEWAY_HOST,
      // What Claude Code is to think it runs on, so it sends what goes with that. It gets a stand-in.
      GITHOST_CLAUDE: claude,
      // githostd sends one with each call, and ContainerEgress drops it.
      GITHOSTD_TOKEN: "added-outside",
    },
  };
}

export { GATEWAY_HOST, agentStart };
