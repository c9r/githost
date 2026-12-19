// The RunnerQueue Domain's state for one invocation (backend-types), and its ports: what it reaches
// outside its own storage. Kept apart from the contract (runner-queue.ts), which callers import.
import type * as Places from "../tenant/places/places.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import type { AgentImage } from "@githost/lib/agent-image";
import type { AgentSize } from "@githost/lib/agent-size";
import type * as Inbound from "@githost/lib/inbound";
import type {
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type { OpenedClaims } from "@githost/lib/claims";
import type * as RunnerQueue from "./runner-queue.ts";

/** The runner whose container is wanted, and whose it is. */
interface RunnerQueueBoot {
  readonly runnerId: string;
  readonly ownerId: number;
  readonly agentId: number;
  /** A boot's: the size the container starts at next; absent, the engine keeps what it has. */
  readonly size?: AgentSize | undefined;
  /** A boot's: the image the container starts with next; absent, the engine keeps what it has. */
  readonly image?: AgentImage | undefined;
}

/**
 * How asking went: it's up or starting; not now, so ask again; or never, so don't. An `error` is
 * shown to the person whose agent it is.
 */
type RunnerQueueBooted =
  /** `error`: how the container before this one failed, when it did: it may again. */
  | { readonly kind: "up"; readonly error: string | null }
  | { readonly kind: "retry"; readonly error: string }
  | { readonly kind: "refused"; readonly error: string };

/**
 * What the queue reaches outside itself, each one subrequest. The Worker wires them from env
 * (runner-queue-ports.ts); a test sets fakes before the first call.
 */
interface RunnerQueuePorts {
  /** Have this `container` runner's container up. It answers, and never throws. */
  boot(runner: RunnerQueueBoot): Promise<RunnerQueueBooted>;
  /** End its container for good and delete its saved folder; whether the engine took it. Never throws. */
  forget(runner: RunnerQueueBoot): Promise<boolean>;
  /**
   * A person in this `container` runner's agent's machine (program#394): `request` carried to its
   * ContainerDomain's `/machine/<op>` under repo's seal for the agent, its answer as it comes (a shell's
   * is a WebSocket). auth decided who may before it asked. One call.
   */
  machine(
    runner: { readonly runnerId: string; readonly agentId: number },
    op: string,
    request: Request,
  ): Promise<Response>;
  /** One sendBatch to githost-session-moved (at most 100 messages). */
  sendMoves(messages: readonly Inbound.SessionMovedMessage[]): Promise<void>;
  /** One send of a disk message to githost-session-moved. */
  sendDisk(message: Inbound.RunnerDiskMessage): Promise<void>;
  /** One send of its machine's transition to githost-session-moved. */
  sendMachine(message: Inbound.RunnerMachineMessage): Promise<void>;
  /** One send of a remove job's answer to githost-session-moved. */
  sendRemoved(message: Inbound.RunnerRemovedMessage): Promise<void>;
  /** Which of `ids` are owners of the organization `orgId` (its Tenant's members/which). */
  orgOwners(orgId: number, ids: readonly number[]): Promise<readonly number[]>;
  /**
   * Whether the payer `tenantId` may start an agent's container: null, or why not, in its words
   * (its Tenant's usage/minutes/admit). No answer is no refusal: it never throws.
   */
  admitMinutes(tenantId: number): Promise<string | null>;
  /**
   * The container `holder`'s place among the payer's agents running at once (its Tenant's places, kind
   * "session"): `holds` it already, `wants` one. undefined when the Tenant doesn't answer. Never throws.
   */
  askPlace(
    tenantId: number,
    holder: string,
    ask: { readonly holds: boolean; readonly wants: boolean },
  ): Promise<Places.Answer | undefined>;
  /** Charge the payer `tenantId` minutes, once by the charge's key (its Tenant's usage/ci/charge). */
  chargeMinutes(tenantId: number, body: Usage.CiChargeBody): Promise<void>;
}

/**
 * What the runner's reports said since this object started, held in memory rather than written
 * (MECHANISMS.md rule 3: presence lives in memory, and a report that changes nothing writes nothing).
 * The runner reports each minute, which keeps the object in memory while it's alive, so what's here
 * is current then; what's stored is only what's read once the object is gone, and is written when it
 * would mislead (sessions-ops.ts heardOf).
 */
interface RunnerQueueHeard {
  /** When the runner last reported, ms. */
  readonly at: number;
  readonly diskFree: number | null;
  readonly folders: readonly RunnerQueue.Folder[];
  /** The stored disk free and folders, as last written. */
  readonly storedDiskFree: number | null;
  readonly storedFolders: ReadonlyMap<string, number>;
}

interface RunnerQueueContext {
  readonly env: Env;
  readonly state: DurableObjectState;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** The runner row, with what it was heard to say since (`heard`) in place of what's stored. */
  entity: RunnerQueue.Val;
  /** Its reports since this object started; undefined before the first. */
  heard: RunnerQueueHeard | undefined;
  /** When this object started, ms: a runner not heard since may yet be in touch. */
  readonly startedAt: number;
  /** The actor queue's running message's abort (lib/queue.ts). */
  activeStream: AbortController | undefined;
  readonly ports: RunnerQueuePorts;
}

interface RunnerQueueContextAccess {
  readonly context: RunnerQueueContext;
  readonly opened: OpenedClaims | undefined;
}

export type {
  RunnerQueueBoot as Boot,
  RunnerQueueBooted as Booted,
  RunnerQueueContext as Context,
  RunnerQueueContextAccess as ContextAccess,
  RunnerQueueHeard as Heard,
  RunnerQueuePorts as Ports,
};
