// The webhooks aspect's queued work: webhooks/fanout, an event's deliveries to every active hook
// subscribed to it, queued in the transaction that recorded the event (webhooks-ops.ts recorded).
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import * as WebhooksOps from "./webhooks-ops.ts";

interface WebhooksFanoutMessage {
  readonly type: "webhooks/fanout";
  /** The event's seq in the repository's log. */
  readonly seq: number;
}

type WebhooksMessage = WebhooksFanoutMessage;

async function receiveWebhooksMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: WebhooksMessage,
): Promise<void> {
  const access: Repo.ContextAccess = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  // One message type so far: webhooks/fanout.
  await WebhooksOps.fanout(access, message.seq);
}

const webhooksPolicies: Queue.Policies<WebhooksMessage> = {
  "webhooks/fanout": {
    kind: "may-be-dropped",
    why: "Queued so an event's write never waits on the Workers Queue, and so its one sendBatch is bounded (at most MAX_HOOKS hooks × 3 GitHub events). It reads the event and the hooks afresh, so a retry sends the same deliveries under the same guids (receivers dedupe by X-GitHub-Delivery). Dropped after its attempts, that event's deliveries are lost, as a Workers Queue outage would lose them; the hook's log shows none, and nothing else depends on it.",
    cost: 1,
  },
};

export type {
  WebhooksMessage as Message,
  WebhooksFanoutMessage as FanoutMessage,
};
export { receiveWebhooksMessage as receive, webhooksPolicies as policies };
