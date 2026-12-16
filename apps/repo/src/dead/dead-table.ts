// The dead-letter queue's consumer as repo's route table states it: data only, since config reads it
// (config/config-reach.ts). What it does is dead-queue.ts.
import type { Consumer } from "@githost/lib/route-table";

const DEAD_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-dead",
    maxBatchSize: 100,
    subrequestsPerMessage: 0,
    summary:
      "Dead letters: each message another queue's consumer failed on every attempt, logged by what it was and whose, and acked.",
  },
];

export { DEAD_CONSUMERS };
