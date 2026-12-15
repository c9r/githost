// The webhooks aspect's types: webhook definitions and their deliveries. Tables: webhooks (the
// secret sealed under DATA_KEYS, never returned), webhook_deliveries. A delivery's body is GitHub's
// wire format, built by @githost/github-shapes in repo's delivery consumer from the event.
import type * as Repo from "../repo/repo.ts";

/** GitHub's event names a webhook subscribes to, kept open: `*` is every event. */
type WebhookEventName = string;

interface WebhookConfigVal {
  readonly url: string;
  readonly contentType: "json" | "form";
  readonly insecureSsl: boolean;
  /** Whether a secret is set. The secret itself never leaves the Domain. */
  readonly hasSecret: boolean;
}

interface WebhookLastResponse {
  readonly code: number | null;
  readonly status: "unused" | "active" | "failed" | (string & {});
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

/** POST /webhooks and PATCH /webhooks/:id. `secret: null` removes it. */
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

interface DeliveryVal extends DeliveryRef {
  readonly guid: string;
  readonly webhookId: number;
  readonly event: WebhookEventName;
  readonly action: string | null;
  /** The repository event it delivers, or null for a ping. */
  readonly eventSeq: number | null;
  readonly redelivery: boolean;
  readonly state: "pending" | "delivered" | "failed";
  readonly statusCode: number;
  readonly status: string;
  readonly durationMs: number;
  readonly deliveredAt: Repo.Millis | null;
  readonly attempt: number;
  readonly request: DeliveryHalf;
  readonly response: DeliveryHalf;
  /** False when a redelivery can't send the original body (it was cut and its event has gone). */
  readonly redeliverable: boolean;
}

/** POST /deliveries/:id/result: what the delivery consumer saw. */
interface DeliveryResult {
  readonly statusCode: number;
  readonly status: string;
  readonly durationMs: number;
  readonly request: DeliveryHalf;
  readonly response: DeliveryHalf;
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
  DeliveryVal,
  DeliveryResult,
};
