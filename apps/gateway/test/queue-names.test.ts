// A self-hosted instance names its queues `<prefix>-<role>` (scripts/selfhost/render.ts renamer),
// and a staging instance (docs/selfhost/index.md) has a prefix other than `githost`. The queue
// handler finds each consumer by its role, whatever the prefix, so a renamed instance's batches are
// consumed, not retried until they reach the dead-letter queue.
import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker, { consumerFor, CONSUMERS } from "../src/index";
import type { QueueBody, RepoEvent } from "../src/events/emit";

const A = "a".repeat(40);
const B = "b".repeat(40);
const push: RepoEvent = {
  seq: 1,
  id: "qn:1",
  repo: { id: undefined, full_name: "qn", visibility: "private" },
  type: "push",
  action: null,
  actor: { id: 0, login: "x", type: "Bot", kind: "agent" },
  at: new Date().toISOString(),
  payload: { ref: "refs/heads/main", before: A, after: B },
};

async function run(queue: string) {
  const batch = createMessageBatch<QueueBody>(queue, [
    { id: "m1", timestamp: new Date(), attempts: 1, body: push },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return getQueueResult(batch, ctx);
}

describe("queue names: consumers by role, whatever the instance's prefix", () => {
  it.each([
    "githost-events",
    "acme-events",
    "acme-staging-events",
    "acme-events-preview",
  ])("a batch from %s is routed, none retried", async (queue) => {
    const r = await run(queue);
    expect(r.outcome).toBe("ok");
    expect(r.retryMessages).toEqual([]);
    expect(r.retryBatch.retry).toBe(false);
  });

  it("every role is found under another prefix, the longest role first", () => {
    for (const [name, consumer] of Object.entries(CONSUMERS)) {
      const role = name.slice("githost-".length);
      expect(consumerFor(`acme-staging-${role}`), role).toBe(consumer);
      expect(consumerFor(`acme-${role}-preview`), role).toBe(consumer);
    }
    expect(consumerFor("acme-notify-deliver")).toBe(
      CONSUMERS["githost-notify-deliver"],
    );
    expect(consumerFor("acme-hook-deliveries")).toBe(
      CONSUMERS["githost-hook-deliveries"],
    );
  });

  it("a queue with no role here is still retried, not acked", async () => {
    const r = await run("acme-unknown");
    expect(r.retryBatch.retry).toBe(true);
  });
});
