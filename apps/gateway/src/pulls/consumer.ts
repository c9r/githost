// The `collab` queue's consumer: owned by collab, which replaces this stub. It gets `push`
// envelopes (MODEL.md §5) whose payload carries collab's `outgoing_pulls: [{base, number}]`,
// and calls syncForkPulls for each entry. Bounded: one envelope per invocation (max_batch_size 1), ≤ 3 entries × ~4 subrequests.
import type { Env } from "../env";
import type { QueueBody } from "../events/emit";

export async function collabConsumer(batch: MessageBatch<QueueBody>, _env: Env): Promise<void> {
  batch.ackAll();
}
