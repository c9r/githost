// The RunnerQueue Domain's state for one invocation (backend-types), and its ports: what it reaches
// outside its own storage. Kept apart from the contract (runner-queue.ts), which callers import.
import type * as Inbound from "@githost/lib/inbound";
import type {
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type { OpenedClaims } from "@githost/lib/claims";
import type * as RunnerQueue from "./runner-queue.ts";
import type * as Places from "../tenant/places/places.ts";

/** The runner whose container is wanted, and whose it is. */
interface RunnerQueueBoot {
  readonly runnerId: string;
  readonly ownerId: number;
  readonly agentId: number;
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
  /** One sendBatch to githost-session-moved (at most 100 messages). */
  sendMoves(messages: readonly Inbound.SessionMovedMessage[]): Promise<void>;
  /** Which of `ids` are owners of the organization `orgId` (its Tenant's members/which). */
  orgOwners(orgId: number, ids: readonly number[]): Promise<readonly number[]>;
  /** Ask the payer `tenantId`'s Tenant for places (its places aspect). Throws when it can't. */
  places(tenantId: number, ask: Places.Ask): Promise<Places.Answer>;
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
  RunnerQueueBoot as Boot,
  RunnerQueueBooted as Booted,
  RunnerQueueContext as Context,
  RunnerQueueContextAccess as ContextAccess,
  RunnerQueuePorts as Ports,
};
