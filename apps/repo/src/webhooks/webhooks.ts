// The webhooks aspect's types: a repository's webhooks and the log of their deliveries. Tables:
// webhooks (the secret sealed under DATA_KEYS, never returned), webhook_deliveries. A delivery's
// body is GitHub's wire format, built by @githost/github-shapes in the Domain when the delivery is
// prepared; the githost-hook-deliveries consumer (webhooks-queue.ts) sends it and reports back.
import type * as Repo from "../repo/repo.ts";

/** GitHub's event names a webhook subscribes to, kept open: `*` is every event. */
type WebhookEventName = string;

/** GitHub's limit: 20 webhooks per repository. */
const MAX_HOOKS = 20;
/** Pings and redeliveries one hook takes an hour: enough to test a receiver, too few to send at will. */
const ASKS_PER_HOUR = 10;
/** Failed delivery attempts in a row, over at least FAILING_FOR_MS, that turn a hook off. */
const OFF_AFTER_FAILURES = 50;
const FAILING_FOR_MS = 24 * 3_600_000;
/** Event names a hook subscribes to, each matching EVENT_NAME. */
const MAX_EVENTS = 100;
const EVENT_NAME = /^[a-z_*]{1,64}$/;
/** A secret's length, in characters. */
const MAX_SECRET = 1000;
/** A target URL's length, in characters. */
const MAX_URL = 2048;
/** Deliveries kept per hook: older ones are pruned as new ones are recorded. */
const KEEP_DELIVERIES = 500;
/** How long a delivery is kept, from when it was made: 30 days. */
const DELIVERY_KEEP_MS = 30 * 86_400_000;
/** Stored request and response bodies past this many characters are cut, with their length kept. */
const MAX_STORED_BODY = 65_536;
/** A delivery page's size at most (GitHub's per_page). */
const MAX_DELIVERY_PAGE = 100;

interface WebhookConfigVal {
  readonly url: string;
  readonly contentType: "json" | "form";
  readonly insecureSsl: boolean;
  /** Whether a secret is set. The secret itself never leaves the Domain. */
  readonly hasSecret: boolean;
}

interface WebhookLastResponse {
  readonly code: number | null;
  readonly status: "unused" | "active" | "failed";
  readonly message: string | null;
}

interface WebhookRef extends Repo.Ref {
  readonly webhookId: number;
}

interface WebhookVal extends WebhookRef, Repo.Versioned {
  readonly name: "web";
  readonly active: boolean;
  readonly events: readonly WebhookEventName[];
  readonly config: WebhookConfigVal;
  readonly lastResponse: WebhookLastResponse;
  readonly createdAt: Repo.Millis;
  readonly updatedAt: Repo.Millis;
}

/**
 * POST /webhooks and PATCH /webhooks/:id. Absent fields keep what the hook has (a new hook: active,
 * `push`, json, no secret); `secret: null` or "" removes it. `url` is required to create one.
 */
interface WebhookWrite {
  readonly active?: boolean | undefined;
  readonly events?: readonly WebhookEventName[] | undefined;
  readonly addEvents?: readonly WebhookEventName[] | undefined;
  readonly removeEvents?: readonly WebhookEventName[] | undefined;
  readonly url?: string | undefined;
  readonly contentType?: "json" | "form" | undefined;
  readonly insecureSsl?: boolean | undefined;
  readonly secret?: string | null | undefined;
}

interface DeliveryHalf {
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: string | null;
  /** The body's length when it was longer than what's stored. */
  readonly cut: number | null;
}

interface DeliveryRef extends Repo.Ref {
  readonly deliveryId: number;
}

/** A delivery in a hook's log, as a list shows it. */
interface DeliverySummary extends DeliveryRef {
  readonly guid: string;
  readonly webhookId: number;
  readonly event: WebhookEventName;
  readonly action: string | null;
  /** The repository event it delivers, or null for a ping. */
  readonly eventSeq: number | null;
  readonly redelivery: boolean;
  /** The response's status, 0 when there was none (refused, unreachable, timed out). */
  readonly statusCode: number;
  readonly status: string;
  readonly durationMs: number;
  readonly deliveredAt: Repo.Millis;
  readonly attempt: number;
}

/** One delivery, with its request and response. */
interface DeliveryVal extends DeliverySummary {
  readonly request: DeliveryHalf;
  readonly response: DeliveryHalf;
  /** False when a redelivery can't send the original body (it was cut and its event has gone). */
  readonly redeliverable: boolean;
}

/**
 * A githost-hook-deliveries message: one delivery to send, whether of an event, a ping or a
 * redelivery. The body is built when it's prepared, so a message stays small.
 */
interface DeliveryMessage {
  readonly repoId: number;
  readonly webhookId: number;
  /** GitHub's event and action: `push`, `issues` `opened`, `ping`. */
  readonly event: WebhookEventName;
  readonly action: string | null;
  /** The repository event it delivers, or null for a ping. */
  readonly eventSeq: number | null;
  /** The same for every attempt of one event to one hook, and for its redeliveries. */
  readonly guid: string;
  /** The delivery whose request is sent again, or null. */
  readonly redeliver: number | null;
}

/** POST /webhooks/:id/prepare's answer: the request to send, signed in the Domain. */
interface PreparedDelivery {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The body as sent: the JSON, or `payload=` and the JSON encoded for a form hook. */
  readonly body: string;
  /** The JSON the body carries, as the log keeps it. */
  readonly payload: string;
}

/** POST /webhooks/:id/deliveries: what the delivery consumer saw. */
interface DeliveryResult {
  readonly message: DeliveryMessage;
  readonly attempt: number;
  readonly statusCode: number;
  readonly status: string;
  readonly durationMs: number;
  readonly request: {
    readonly headers: Readonly<Record<string, string>>;
    readonly payload: string;
  };
  readonly response: {
    readonly headers: Readonly<Record<string, string>>;
    readonly payload: string | null;
  };
}

export type {
  WebhookEventName as EventName,
  WebhookConfigVal as ConfigVal,
  WebhookLastResponse as LastResponse,
  WebhookRef as Ref,
  WebhookVal as Val,
  WebhookWrite as Write,
  DeliveryHalf,
  DeliveryRef,
  DeliverySummary,
  DeliveryVal,
  DeliveryMessage,
  PreparedDelivery,
  DeliveryResult,
};
export {
  DELIVERY_KEEP_MS,
  EVENT_NAME,
  KEEP_DELIVERIES,
  MAX_DELIVERY_PAGE,
  MAX_EVENTS,
  MAX_HOOKS,
  ASKS_PER_HOUR,
  OFF_AFTER_FAILURES,
  FAILING_FOR_MS,
  MAX_SECRET,
  MAX_STORED_BODY,
  MAX_URL,
};
