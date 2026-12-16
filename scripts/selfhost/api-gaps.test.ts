import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  consumedQueues,
  queueListAnswer,
  routePatterns,
  startApiGaps,
  type QueueEntry,
} from "./api-gaps.ts";

const queues = new Map<string, QueueEntry>([
  ["g-dead", { queue_id: "d1", queue_name: "g-dead", consumers: [] }],
  ["g-wake", { queue_id: "w1", queue_name: "g-wake", consumers: [] }],
]);

void describe("queueListAnswer", () => {
  void it("finds a queue by name, as cf deploy asks", () => {
    const a = queueListAnswer(
      queues,
      new URLSearchParams("page=1&name=g-wake"),
    ) as {
      result: QueueEntry[];
    };
    assert.deepEqual(
      a.result.map((q) => q.queue_id),
      ["w1"],
    );
  });
  void it("finds several names asked at once", () => {
    const a = queueListAnswer(
      queues,
      new URLSearchParams("name=g-wake&name=g-dead&page=1"),
    ) as { result: QueueEntry[] };
    assert.deepEqual(a.result.map((q) => q.queue_id).sort(), ["d1", "w1"]);
  });
  void it("answers none for a queue no Worker consumes", () => {
    const a = queueListAnswer(queues, new URLSearchParams("name=g-new")) as {
      result: QueueEntry[];
    };
    assert.deepEqual(a.result, []);
  });
  void it("ends the list after its first page", () => {
    const a = queueListAnswer(queues, new URLSearchParams("page=2")) as {
      result: QueueEntry[];
    };
    assert.deepEqual(a.result, []);
  });
});

void describe("consumedQueues", () => {
  void it("reads each Worker's consumers, skipping one that isn't there", async () => {
    const got = await consumedQueues(
      "acct",
      ["g-repo", "g-gone"],
      async (path) =>
        path.includes("g-gone")
          ? new Response("{}", { status: 404 })
          : Response.json({
              result: [{ queue_id: "w1", queue_name: "g-wake" }],
            }),
    );
    assert.deepEqual([...got.keys()], ["g-wake"]);
  });
});

void describe("routePatterns", () => {
  void it("reads patterns written either way", () =>
    assert.deepEqual(
      routePatterns('["a.example/x", {"pattern": "a.example/y"}]'),
      ["a.example/x", "a.example/y"],
    ));
  void it("reads nothing from what isn't a list", () =>
    assert.deepEqual(routePatterns("{"), []));
});

void describe("startApiGaps", () => {
  void it("answers the queue list and the zone lookup on loopback", async () => {
    const s = await startApiGaps({
      accountId: "acct",
      queues,
      zone: { id: "z1", name: "example.com" },
    });
    try {
      const q = await fetch(`${s.base}/accounts/acct/queues?name=g-dead`);
      const qb = (await q.json()) as { result: QueueEntry[] };
      assert.equal(qb.result[0]?.queue_id, "d1");
      const z = await fetch(`${s.base}/zones?name=example.com&account.id=acct`);
      const zb = (await z.json()) as { result: { id: string }[] };
      assert.equal(zb.result[0]?.id, "z1");
      const sub = await fetch(`${s.base}/zones?name=g.example.com`);
      const sb = (await sub.json()) as { result: unknown[] };
      assert.equal(sb.result.length, 0);
      const routes = await fetch(`${s.base}/zones/z1/workers/routes`);
      const rb = (await routes.json()) as { result: unknown[] };
      assert.deepEqual(rb.result, []);
    } finally {
      await s.close();
    }
  });
});
