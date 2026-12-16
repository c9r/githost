// What an agent's container starts as (container-domain.ts).
import type { ContainerStartupOptions } from "@cloudflare/workers-types";

/** The host the container calls (GITHOST_GATEWAY), which agent-egress.ts answers. */
const GATEWAY_HOST = "gateway.internal";

/** Half a vCPU, 4 GiB, 8 GB disk: what Claude Code asks for at least (program hosted.md). */
const AGENT_INSTANCE = "standard-1";

/**
 * What an agent's container starts with (crates/githostd/Dockerfile): nothing that's a secret. `keys`: the
 * stand-ins for its saved keys and what makes programs trust the intercept (agent-keys.ts), passed on by
 * githostd to its sessions by name; none adds nothing, so a container without keys starts as before.
 */
function agentStart(
  image: string | undefined,
  origin: string,
  claude: "key" | "token",
  keys: Readonly<Record<string, string>> = {},
): ContainerStartupOptions {
  const names = Object.keys(keys);
  return {
    ...(image !== undefined ? { image } : {}),
    instance: AGENT_INSTANCE,
    env: {
      // First, so nothing of githost's own can be named over (agent-keys.ts keeps such names out too).
      ...keys,
      GITHOST_URL: origin,
      GITHOST_GATEWAY: "http://" + GATEWAY_HOST,
      // What Claude Code is to think it runs on, so it sends what goes with that. It gets a stand-in.
      GITHOST_CLAUDE: claude,
      // githostd sends one with each call, and ContainerEgress drops it.
      GITHOSTD_TOKEN: "added-outside",
      ...(names.length === 0
        ? {}
        : {
            // trust-intercept.sh adds the intercept's certificate to the system's list as it starts.
            GITHOST_INTERCEPT: "1",
            // githostd clears its sessions' environment: these it passes on (config.rs in_container).
            GITHOST_PASS_ENV: names.join(" "),
          }),
    },
  };
}

export { GATEWAY_HOST, agentStart };
