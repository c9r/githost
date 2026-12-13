// Queue consumers hold their batch bounds in code, not only in wrangler's max_batch_size (issue
// queue-batch-caps-in-code): a batch larger than configured is worked up to the bound and the rest
// retried, so an invocation's subrequests stay fixed whatever the runtime hands it.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted, runWith } from "../src/budget";
import { BINDINGS } from "../src/index";
import type { QueueBody, RepoEvent } from "../src/events/emit";
import { collabConsumer, FORK_SYNC } from "../src/pulls/consumer";
import { consume, MAX_BATCH } from "../src/search/consumer";
import { fakeBatch, fakeMessage } from "./batch";
import { envWith } from "./env-with";

const push = (repo: string, over: Partial<RepoEvent> = {}): RepoEvent => ({
  seq: 2,
  id: `${repo}:2`,
  repo: { id: 1, full_name: repo, visibility: "public" },
  type: "push",
  action: null,
  actor: { id: 1, login: "qc-actor", type: "User", kind: "human" },
  at: new Date().toISOString(),
  payload: {
    ref: "refs/heads/main",
    before: "a".repeat(40),
    after: "b".repeat(40),
    default_branch: "main",
    created: false,
    deleted: false,
  },
  ...over,
});

describe("queue consumers bound their batches in code", () => {
  it("search works MAX_BATCH repositories and retries the rest untouched", async () => {
    const ms = ["qc/s0", "qc/s1", "qc/s2", "qc/s3"].map((repo) =>
      fakeMessage<unknown>({ repo }),
    );
    await consume(fakeBatch("githost-search", ms), env);
    const untouched = ms.slice(MAX_BATCH);
    expect(untouched.map((m) => [m.acked, m.retried])).toEqual(
      untouched.map(() => [false, {}]),
    );
    // The worked ones were acked, or retried after a delay (no such repository to index).
    for (const m of ms.slice(0, MAX_BATCH))
      expect(m.acked || m.retried?.delaySeconds !== undefined).toBe(true);
  });

  it("collab works one envelope and retries the rest", async () => {
    const ms = [push("qc/c0"), push("qc/c1")].map((b) =>
      fakeMessage<QueueBody>(b),
    );
    await collabConsumer(fakeBatch("githost-collab", ms), env);
    expect(ms[1]?.retried).toEqual({});
    expect(ms[1]?.acked).toBe(false);
  });

  it("a fork's default-branch push reads its commits and sends the fork re-sync on as its own envelope", async () => {
    const sent: unknown[] = [];
    const queue: { send(body: QueueBody): Promise<unknown> } = {
      send: async (b) => void sent.push(b),
    };
    const e = envWith({ COLLAB_QUEUE: queue });
    const budget = new Budget(100);
    const body = push("qc-org/fork", {
      payload: {
        ref: "refs/heads/main",
        before: "a".repeat(40),
        after: "b".repeat(40),
        default_branch: "main",
        created: false,
        deleted: false,
        outgoing_pulls: [
          { base: "qc-org/base", base_key: "k", number: 1 },
          { base: "qc-org/base", base_key: "k", number: 2 },
          { base: "qc-org/base", base_key: "k", number: 3 },
        ],
      },
    });
    const m = fakeMessage<QueueBody>(body);
    await runWith(budget, () =>
      collabConsumer(
        fakeBatch("githost-collab", [m]),
        budgeted(e, budget, BINDINGS),
      ),
    );
    expect(m.acked).toBe(true);
    expect(sent).toEqual([{ ...body, type: FORK_SYNC }]);
    // The commit read (this repository has none: 1) and the send; no fork re-sync here.
    expect(budget.used).toBe(2);
  });
});
