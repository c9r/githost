// The Inbox Domain's runtime shapes (backend-types): its Context, the claims a request carried, and
// the ports through which it reaches anything outside its own storage. The contract's types are in
// inbox.ts; these are the Domain's own.
import type * as MentionsSql from "./mentions/mentions-sql.ts";
import type {
  DurableObjectState,
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import type { Env } from "../cloudflare.ts";
import type { StandIn } from "@githost/directory/read";
import type { OpenedClaims } from "@githost/lib/claims";
import type * as Reach from "../tenant/reach/reach.ts";
import type * as Timeline from "../tenant/timeline/timeline.ts";
import type * as Inbox from "./inbox.ts";

/** A browser's PushSubscription as a device keeps it (its keys flat). */
interface PushAddress {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

/** What every push says: a pointer to one subject, already in words. */
interface Push {
  /** The subject's key (the slot's), from which the push service's collapse key is made. */
  readonly key: string;
  readonly title: string;
  readonly body: string;
  /** Where the push opens: a path on githost. */
  readonly url: string;
  /** The thread it points at (0 for a test or a summary). */
  readonly threadId: number;
  /** When the change settled. */
  readonly at: number;
}

/** What one send came to. `gone`: the device unsubscribed (404/410), so its row goes. */
type PushOutcome =
  | { readonly kind: "sent" }
  | { readonly kind: "gone" }
  | { readonly kind: "retry"; readonly after: number }
  | { readonly kind: "refused"; readonly status: number };

/** The push services: exactly one subrequest a send. */
interface PushPort {
  send(address: PushAddress, push: Push, now: number): Promise<PushOutcome>;
}

/** The wake queue (githost-wake, consumed in auth): one subrequest a send. */
interface WakePort {
  send(message: Inbox.WakeMessage): Promise<void>;
}

/** The Tenant reads the Inbox makes, one subrequest each. */
interface InboxTenantPort {
  /** The directory: the Tenant each of these repositories is in, at most 100; one it hasn't is left out. */
  ofRepos(repoIds: readonly number[]): Promise<ReadonlyMap<number, number>>;
  /** An agent's grant and its version at its home Tenant; 403 `no-grant` when the home holds none (fail closed). */
  grant(homeId: number, accountId: number): Promise<Reach.GrantAnswer>;
  /**
   * `POST /reach/roles` at one Tenant: each (repository, account) pair's role, for a settle turn's
   * readability and who's asking. A pair with no role is left out.
   */
  roles(tenantId: number, body: Reach.RolesBody): Promise<Reach.RolesAnswer>;
  /** `POST /timeline/messages` at an agent's home: keep these in its agents' timelines. */
  recordMessages(
    homeId: number,
    body: Timeline.RecordBody,
  ): Promise<Timeline.RecordAnswer>;
}

/** Who stands in for a retired agent, and their Inbox: one subrequest each. */
interface HeirPort {
  /** The directory's answer (standIns): the nearest active ancestor, or the person above; or null. */
  of(accountId: number): Promise<StandIn | null>;
  /** Who sent a message, as the directory says where they stand now; null when they're gone. */
  sender(accountId: number): Promise<Inbox.Sender | null>;
  deliver(accountId: number, body: Inbox.ForwardedDeliveries): Promise<void>;
  message(
    accountId: number,
    body: Inbox.ForwardedMessage,
  ): Promise<Inbox.MessageAnswer>;
}

/** For a message sent while its sender's other acts are refused (held-ops.ts): one subrequest each. */
interface HeldPort {
  /** The directory: whether `recipient` answers for the live agent `agent` (its owner, or up its chain). */
  answersFor(agent: number, recipient: number): Promise<boolean>;
  /** `POST /held` at the agent's own Inbox: one more held send this hour, or HttpError 429. */
  take(agent: number): Promise<void>;
}

/** The repositories whose comments mentioned the agent: one subrequest each. */
interface InboxRepoPort {
  /** `POST /mentions/heard` at one repository: the agent heard these comments that mentioned it. */
  mentionsHeard(
    repoId: number,
    heard: readonly MentionsSql.Heard[],
  ): Promise<void>;
}

/** What the Inbox reaches outside its storage. The Worker wires the real ones; tests give fakes. */
interface InboxPorts {
  /** The clock every time the Domain writes comes from. */
  readonly now: () => number;
  readonly push: PushPort;
  readonly wake: WakePort;
  readonly tenant: InboxTenantPort;
  readonly heir: HeirPort;
  readonly held: HeldPort;
  readonly repo: InboxRepoPort;
}

/** The Domain's state for one invocation: what every aspect's ops read and write. */
interface InboxContext {
  readonly env: Env;
  readonly state: DurableObjectState;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  /** The entity row; reassigned on every init. */
  entity: Inbox.Val;
  /** Set while a queue message runs (lib/queue.ts). */
  activeStream: AbortController | undefined;
  /**
   * When this object's last open channel last closed, in memory only (MECHANISMS.md §6: presence is
   * never a row). Undefined after an eviction, which takes longer idle than a long-poll's gap.
   */
  channelClosedAt?: number;
  /**
   * How many times running the judgment has found the agent still listening and judged "gone" again
   * later (wake-ops.ts GONE_STEPS_MS), in memory only: reset when it listens anew, or is told gone.
   */
  goneChecks?: number;
  /** Reassigned on every init, so a test's fakes reach a cached context. */
  ports: InboxPorts;
}

/** A Context and the claims the request carried (undefined: anonymous, or queued work). */
interface InboxContextAccess {
  readonly context: InboxContext;
  readonly opened: OpenedClaims | undefined;
  /** What the caller's token may see (null: everything; always null for service claims). */
  readonly scope: Inbox.Scope | null;
}

export type {
  HeirPort,
  HeldPort,
  InboxRepoPort,
  InboxContext as Context,
  InboxContextAccess as ContextAccess,
  InboxPorts as Ports,
  InboxTenantPort as TenantPort,
  Push,
  PushAddress,
  PushOutcome,
  PushPort,
  WakePort,
};
