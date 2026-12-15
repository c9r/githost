// The RunnerQueue Domain's state for one invocation (backend-types), and its ports: what it reaches
// outside its own storage. Kept apart from the contract (runner-queue.ts), which callers import.
import type {
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type { OpenedClaims } from "@githost/lib/claims";
import type * as RunnerQueue from "./runner-queue.ts";

/**
 * What the queue reaches outside itself, each one subrequest. The Worker wires them from env
 * (runner-queue-ports.ts); a test sets fakes before the first call.
 */
interface RunnerQueuePorts {
  /** One sendBatch to githost-session-moved (at most 100 messages). */
  sendMoves(
    messages: readonly RunnerQueue.SessionMovedMessage[],
  ): Promise<void>;
  /** An agent's grant version at its home Tenant; 403 `no-grant` when the home holds none (fail closed). */
  grantVersion(agentId: number, homeId: number): Promise<number>;
  /** Which of `ids` are owners of the organization `orgId` (its Tenant's members/which). */
  orgOwners(orgId: number, ids: readonly number[]): Promise<readonly number[]>;
}

interface RunnerQueueContext {
  readonly env: Env;
  readonly state: DurableObjectState;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** The runner row; aspects reassign it after a write that changes it. */
  entity: RunnerQueue.Val;
  /** The actor queue's running message's abort (lib/queue.ts). */
  activeStream: AbortController | undefined;
  readonly ports: RunnerQueuePorts;
}

interface RunnerQueueContextAccess {
  readonly context: RunnerQueueContext;
  readonly opened: OpenedClaims | undefined;
}

export type {
  RunnerQueueContext as Context,
  RunnerQueueContextAccess as ContextAccess,
  RunnerQueuePorts as Ports,
};
