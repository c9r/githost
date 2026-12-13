// The `ci` queue consumer's subrequest audit, measured as #42's harness (queue-budget.test.ts)
// does: the worst-case batch (100 messages that all start runs, across more repositories than
// one invocation takes) under production's counting Env. Each invocation makes at most
// MAX_REPOS Repo DO calls (one triggerDispatches per repository) and nothing else; messages for
// further repositories are retried, never dropped, and the retries drain.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, BUDGET, budgeted, runWith } from "../src/budget";
import type { Env } from "../src/env";
import { BINDINGS } from "../src/index";
import { ciConsumer, MAX_REPOS } from "../src/ci/trigger";

const A = "a".repeat(40);
const N = 100;
const REPOS = 20;

/** A push to repository `r % REPOS` (each one starts a run: a branch, a new commit). */
const push = (i: number) => ({
  id: `qci${i}:${i + 2}`,
  repo: {
    id: 800_000 + (i % REPOS),
    full_name: `qci-org/r${i % REPOS}`,
    visibility: "public",
  },
  type: "push",
  action: null,
  actor: { id: 1, login: "qci-actor", type: "Bot", kind: "agent" },
  at: new Date().toISOString(),
  payload: {
    ref: `refs/heads/b${i}`,
    before: A,
    after: (i + 1).toString(16).padStart(40, "0"),
  },
});

describe("ci queue consumer: worst-case subrequests per invocation", () => {
  // 30 s, not vitest's default 5: it drives 100 messages through the consumer against real Repo
  // Durable Objects, invocation after invocation until the retries drain: 5 s or more on a
  // loaded machine (measured 5.1 and 6.7 s), which is a timeout, not a finding.
  it(`100 messages across ${REPOS} repositories: ≤ ${MAX_REPOS} Repo DO calls per invocation, and every retried message drains`, async () => {
    expect(MAX_REPOS).toBeLessThanOrEqual(BUDGET);
    let left = Array.from({ length: N }, (_, i) => push(i));
    const acked = new Set<string>();
    const per: number[] = [];
    for (let runs = 0; left.length; runs++) {
      if (runs > 20) throw new Error("never drains");
      const retried: typeof left = [];
      const batch = {
        queue: "githost-ci",
        messages: left.map((body) => ({
          id: crypto.randomUUID(),
          timestamp: new Date(),
          body,
          attempts: 1,
          ack: () => {
            expect(acked.has(body.id), `${body.id} acked twice`).toBe(false);
            acked.add(body.id);
          },
          retry: () => retried.push(body),
        })),
        ackAll() {},
        retryAll() {},
      } as unknown as MessageBatch<unknown>;
      const budget = new Budget(1000);
      await runWith(budget, () =>
        ciConsumer(batch, budgeted(env as unknown as Env, budget, BINDINGS)),
      );
      per.push(budget.used);
      expect(
        budget.used,
        `invocation ${runs + 1}: ${budget.used} subrequests`,
      ).toBeLessThanOrEqual(MAX_REPOS);
      left = retried;
    }
    expect(acked.size).toBe(N);
    // 20 repositories, 8 a run: three invocations.
    expect(per).toEqual([MAX_REPOS, MAX_REPOS, REPOS - 2 * MAX_REPOS]);
    console.log(
      `ci consumer: subrequests per invocation ${per.join(", ")} (ceiling ${MAX_REPOS}: one Repo DO triggerDispatches per repository)`,
    );
  }, 30_000);
});
