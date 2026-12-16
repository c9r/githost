// What an agent's container runs: chosen by whoever starts the agent (start_agent's `image`), kept with
// its container's runner so a wake starts the same one, and passed to Cloudflare as the start's named
// image (apps/engine container-domain.ts). Everyone's is `standard`; `web` adds WebKit, Safari's engine,
// for agents that judge pages in it. WebKit's libraries cost every cold start tens of seconds, so only an
// agent that needs it pays for it (program projects/runner/notebooks/kit.md).

const AGENT_IMAGES = ["standard", "web"] as const;

type AgentImage = (typeof AGENT_IMAGES)[number];

/** What an agent's container runs when nobody asked for an image. */
const DEFAULT_AGENT_IMAGE: AgentImage = "standard";

/** Each image in words, for whoever chooses one. */
const AGENT_IMAGE_WORDS: Readonly<Record<AgentImage, string>> = {
  standard:
    "Claude Code, git, gh, Node, Python, Rust, pnpm and a headless Chrome",
  web: "the standard image and WebKit (Safari's engine), for judging pages; its containers start more slowly",
};

/** The named image each is, among the engine's AgentContainer images (apps/engine resources.ts). */
const AGENT_IMAGE_KEYS: Readonly<Record<AgentImage, string>> = {
  standard: "agent",
  web: "agent-web",
};

const isAgentImage = (v: unknown): v is AgentImage =>
  typeof v === "string" && (AGENT_IMAGES as readonly string[]).includes(v);

/** The images in words, as a refusal or a tool's description gives them. */
const agentImagesSaid = (): string =>
  AGENT_IMAGES.map((s) => `"${s}" (${AGENT_IMAGE_WORDS[s]})`).join(", ");

export type { AgentImage };
export {
  AGENT_IMAGES,
  AGENT_IMAGE_KEYS,
  AGENT_IMAGE_WORDS,
  DEFAULT_AGENT_IMAGE,
  agentImagesSaid,
  isAgentImage,
};
