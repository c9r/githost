import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  consumedQueues,
  queueListAnswer,
  startQueueNames,
  type QueueEntry,
} from "./queue-names.ts";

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

void describe("startQueueNames", () => {
  void it("answers the list on loopback", async () => {
    const s = await startQueueNames("acct", queues);
    try {
      const r = await fetch(`${s.base}/accounts/acct/queues?name=g-dead`);
      const body = (await r.json()) as { result: QueueEntry[] };
      assert.equal(body.result[0]?.queue_id, "d1");
    } finally {
      await s.close();
    }
  });
});
