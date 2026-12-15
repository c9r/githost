// Webhooks' port for tests that send no delivery: a send is a bug there. webhooks.test.ts gives
// its own, which records each call.
import type * as WebhooksPort from "../../src/webhooks/webhooks-port.ts";

export const NO_WEBHOOKS: WebhooksPort.Port = {
  send: () => Promise.reject(new Error("no webhook deliveries here")),
  people: () => Promise.reject(new Error("no webhook deliveries here")),
};
