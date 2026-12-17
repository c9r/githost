// How big an agent's container is: chosen by whoever starts the agent (start_agent's `size`), kept with
// its container's runner so a wake starts it at the same size, and passed to Cloudflare as the start's
// named instance type (apps/engine agent-start.ts). The smallest is what Claude Code needs at least, and
// what an agent gets unless someone asks for more: a person's agent that reads and writes code needn't
// pay for a build machine. An agent that builds a large project, as githost's own agents do, needs the
// disk of the larger ones (program projects/runner/notebooks/box.md).
//
// Cloudflare's names, as their limits page gives them; `lite` and `basic` are too small for Claude Code.

const AGENT_SIZES = [
  "standard-1",
  "standard-2",
  "standard-3",
  "standard-4",
] as const;

type AgentSize = (typeof AGENT_SIZES)[number];

/** What an agent's container is when nobody asked for a size. */
const DEFAULT_AGENT_SIZE: AgentSize = "standard-1";

/** Each size in words, for whoever chooses one. */
const AGENT_SIZE_WORDS: Readonly<Record<AgentSize, string>> = {
  "standard-1": "½ vCPU, 4 GiB memory, 8 GB disk",
  "standard-2": "1 vCPU, 6 GiB memory, 12 GB disk",
  "standard-3": "2 vCPU, 8 GiB memory, 16 GB disk",
  "standard-4": "4 vCPU, 12 GiB memory, 20 GB disk",
};

/** Each size's disk, bytes, as Cloudflare gives it (GB, not GiB): what githostd's free space is out of. */
const AGENT_SIZE_DISK: Readonly<Record<AgentSize, number>> = {
  "standard-1": 8e9,
  "standard-2": 12e9,
  "standard-3": 16e9,
  "standard-4": 20e9,
};

/** Each size's vCPUs, as Cloudflare gives them: what a devcontainer's `hostRequirements.cpus` is met by. */
const AGENT_SIZE_VCPU: Readonly<Record<AgentSize, number>> = {
  "standard-1": 0.5,
  "standard-2": 1,
  "standard-3": 2,
  "standard-4": 4,
};

/** Each size's memory, bytes, as Cloudflare gives it (GiB). */
const AGENT_SIZE_MEMORY: Readonly<Record<AgentSize, number>> = {
  "standard-1": 4 * 2 ** 30,
  "standard-2": 6 * 2 ** 30,
  "standard-3": 8 * 2 ** 30,
  "standard-4": 12 * 2 ** 30,
};

const isAgentSize = (v: unknown): v is AgentSize =>
  typeof v === "string" && (AGENT_SIZES as readonly string[]).includes(v);

/** The sizes in words, as a refusal or a tool's description gives them. */
const agentSizesSaid = (): string =>
  AGENT_SIZES.map((s) => `"${s}" (${AGENT_SIZE_WORDS[s]})`).join(", ");

export type { AgentSize };
export {
  AGENT_SIZES,
  AGENT_SIZE_DISK,
  AGENT_SIZE_MEMORY,
  AGENT_SIZE_VCPU,
  AGENT_SIZE_WORDS,
  DEFAULT_AGENT_SIZE,
  agentSizesSaid,
  isAgentSize,
};
