// What an agent's container starts as (container-domain.ts).
import { LOGIN_HOST } from "./agent-login.ts";
import type { ContainerStartupOptions } from "@cloudflare/workers-types";
import {
  AGENT_IMAGE_KEYS,
  DEFAULT_AGENT_IMAGE,
  type AgentImage,
} from "@githost/lib/agent-image";
import { DEFAULT_AGENT_SIZE, type AgentSize } from "@githost/lib/agent-size";

/** The host the container calls (GITHOST_GATEWAY), which agent-egress.ts answers. */
const GATEWAY_HOST = "gateway.internal";

/**
 * What an agent's container starts with (crates/githostd/Dockerfile): nothing that's a secret. `keys`: the
 * stand-ins for its saved keys and what makes programs trust the intercept (agent-keys.ts), passed on by
 * githostd to its sessions by name; none adds nothing, so a container without keys starts as before.
 * `size`: the instance type, as whoever started the agent chose it (lib's agent-size.ts). `secrets`: the codespace
 * secrets' values and GITHOST_SECRET_ENV naming them (codespace-secrets.ts), which githostd gives to processes
 * only; never named in GITHOST_PASS_ENV, whose values it writes to a settings file. `door`: the
 * machine door's key for this start (machine-door.ts).
 */
function agentStart(
  image: string | undefined,
  origin: string,
  claude: "key" | "token",
  keys: Readonly<Record<string, string>> = {},
  size: AgentSize = DEFAULT_AGENT_SIZE,
  secrets: Readonly<Record<string, string>> = {},
  door?: string,
): ContainerStartupOptions {
  const names = Object.keys(keys);
  return {
    ...(image !== undefined ? { image } : {}),
    instance: size,
    env: {
      // First, so nothing of githost's own can be named over (agent-keys.ts and codespace-secrets.ts keep such
      // names out too). A saved key's stand-in over a secret of its name (container-domain.ts drops that one).
      ...secrets,
      ...keys,
      GITHOST_URL: origin,
      GITHOST_GATEWAY: "http://" + GATEWAY_HOST,
      // The owner's sign-in, for a session under Remote Control (agent-login.ts): a host of its own, which the RC
      // sandbox denies to the agent's tools; githostd, outside it, asks there. Answered only for opted-in agents.
      GITHOST_LOGIN_DOOR: "http://" + LOGIN_HOST,
      // What Claude Code is to think it runs on, so it sends what goes with that. It gets a stand-in.
      GITHOST_CLAUDE: claude,
      // githostd sends one with each call, and ContainerEgress drops it.
      GITHOSTD_TOKEN: "added-outside",
      // The size it started at: githostd says it as it takes work, so a start asking another size
      // gets a container of that size rather than this one (jobs-ops.ts take).
      GITHOST_SIZE: size,
      // The machine door's key, fresh at each start (machine-door.ts); githostd keeps it from sessions.
      ...(door === undefined ? {} : { GITHOSTD_DOOR_KEY: door }),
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

/**
 * The named image (Cloudflare's durable_object policy: the class's `images`) an agent's container starts
 * from. A deploy that hasn't built the one asked for yet starts the standard one, and says so, rather
 * than not starting the agent at all.
 */
function imageOf(
  images: Readonly<Record<string, string | undefined>>,
  image: AgentImage,
): string | undefined {
  const key = AGENT_IMAGE_KEYS[image];
  const ref = images[key];
  if (ref !== undefined || image === DEFAULT_AGENT_IMAGE) return ref;
  console.error(
    `container: no ${key} image in this deploy; starting ${AGENT_IMAGE_KEYS[DEFAULT_AGENT_IMAGE]}`,
  );
  return images[AGENT_IMAGE_KEYS[DEFAULT_AGENT_IMAGE]];
}

export { GATEWAY_HOST, agentStart, imageOf };
