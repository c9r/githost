// The inbound queues' contract (src/inbound.ts): each fixture message is accepted or refused by its
// queue's validator as it says, so repo's producers and auth's consumers hold to one shape.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Inbound from "../src/inbound.ts";
import { INBOUND_FIXTURES } from "./fixtures/inbound.ts";

void describe("the inbound queues", () => {
  for (const f of INBOUND_FIXTURES)
    void it(f.name, () => {
      const accepted =
        f.queue === Inbound.WAKE_QUEUE
          ? Inbound.isWakeQueueMessage(f.message)
          : Inbound.isSessionMovedMessage(f.message);
      assert.equal(accepted, f.accepted);
    });

  void it("have unique names, and cover both queues both ways", () => {
    const names = INBOUND_FIXTURES.map((f) => f.name);
    assert.equal(new Set(names).size, names.length);
    for (const queue of [Inbound.WAKE_QUEUE, Inbound.SESSION_MOVED_QUEUE])
      for (const accepted of [true, false])
        assert.ok(
          INBOUND_FIXTURES.some(
            (f) => f.queue === queue && f.accepted === accepted,
          ),
          queue + " " + String(accepted),
        );
  });
});
