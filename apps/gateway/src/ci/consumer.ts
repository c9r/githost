// The `ci` queue's consumer: owned by the ci stream (ci-lead), which replaces this stub.
// It gets the events envelope unchanged (MODEL.md §5) for `push` and `pull_request`.
import type { Env } from "../env";
import type { QueueBody } from "../events/emit";

export async function ciConsumer(batch: MessageBatch<QueueBody>, _env: Env): Promise<void> {
  batch.ackAll();
}
