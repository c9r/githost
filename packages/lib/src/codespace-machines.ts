// The machine types a codespace can run on, as GitHub's Codespaces REST API gives them (`GET
// /repos/{owner}/{repo}/codespaces/machines`, `GET /user/codespaces/{name}/machines`, and a codespace's
// `machine`), so `gh codespace` reads them as it reads GitHub's. A codespace is an agent's machine, and its
// machine types are the agent sizes (agent-size.ts): `name` is the size, which a create's `machine` names
// and the engine passes to Cloudflare as the instance type.
//
// GitHub's schema, and gh's Go struct, take `cpus` as a whole number, so standard-1's half a vCPU says 1
// there and `display_name` says what it is. Matching a devcontainer's `hostRequirements` reads the real
// vCPUs (devcontainer.ts).

import {
  AGENT_SIZES,
  AGENT_SIZE_DISK,
  AGENT_SIZE_MEMORY,
  AGENT_SIZE_VCPU,
  type AgentSize,
} from "./agent-size.ts";

/** GitHub's codespace-machine object. */
interface CodespaceMachine {
  readonly name: AgentSize;
  readonly display_name: string;
  readonly operating_system: "linux";
  readonly storage_in_bytes: number;
  readonly memory_in_bytes: number;
  readonly cpus: number;
  /** "ready" once a prebuild of the repository's config is ready on it; null without (GitHub's values). */
  readonly prebuild_availability: "none" | "ready" | "in_progress" | null;
}

/** vCPUs as GitHub writes cores: "4-core", and "½-core" for half of one. */
const coresSaid = (vcpu: number): string =>
  (vcpu === 0.5 ? "½" : String(vcpu)) + "-core";

/** One size as GitHub's machine: "2-core, 8 GB RAM, 16 GB storage", GitHub's style for display_name. */
function machineOf(size: AgentSize): CodespaceMachine {
  const vcpu = AGENT_SIZE_VCPU[size];
  return {
    name: size,
    display_name:
      coresSaid(vcpu) +
      ", " +
      String(AGENT_SIZE_MEMORY[size] / 2 ** 30) +
      " GB RAM, " +
      String(AGENT_SIZE_DISK[size] / 1e9) +
      " GB storage",
    operating_system: "linux",
    storage_in_bytes: AGENT_SIZE_DISK[size],
    memory_in_bytes: AGENT_SIZE_MEMORY[size],
    cpus: Math.max(1, Math.round(vcpu)),
    prebuild_availability: null,
  };
}

/** Every machine type, smallest first: the `machines` list's body. */
const CODESPACE_MACHINES: readonly CodespaceMachine[] =
  AGENT_SIZES.map(machineOf);

/** What a devcontainer's `hostRequirements` asks at least, in vCPUs and bytes; absent asks nothing. */
interface HostRequirements {
  readonly cpus?: number | undefined;
  readonly memory?: number | undefined;
  readonly storage?: number | undefined;
}

/** Whether `size` meets every requirement asked. */
const meets = (size: AgentSize, asked: HostRequirements): boolean =>
  (asked.cpus === undefined || AGENT_SIZE_VCPU[size] >= asked.cpus) &&
  (asked.memory === undefined || AGENT_SIZE_MEMORY[size] >= asked.memory) &&
  (asked.storage === undefined || AGENT_SIZE_DISK[size] >= asked.storage);

/**
 * The smallest size that meets `asked`, as Codespaces picks the smallest machine type that does; when none
 * does, the largest, `met: false`, so the creation log can say so rather than refuse the codespace.
 */
function sizeMeeting(asked: HostRequirements): {
  readonly size: AgentSize;
  readonly met: boolean;
} {
  const size = AGENT_SIZES.find((s) => meets(s, asked));
  return size === undefined
    ? { size: AGENT_SIZES[AGENT_SIZES.length - 1] ?? "standard-4", met: false }
    : { size, met: true };
}

/** The larger of two sizes. */
const largerSize = (a: AgentSize, b: AgentSize): AgentSize =>
  AGENT_SIZES.indexOf(a) >= AGENT_SIZES.indexOf(b) ? a : b;

export type { CodespaceMachine, HostRequirements };
export { CODESPACE_MACHINES, largerSize, machineOf, meets, sizeMeeting };
