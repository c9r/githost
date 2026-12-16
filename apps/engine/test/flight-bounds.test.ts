// The flight follow's fixed bounds (flight-bounds.ts): comfortably inside both platform limits.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FLIGHT_MAX_BYTES,
  FOLLOW_INVOCATIONS,
  FOLLOW_SUBREQUESTS,
  INVOCATIONS_MAX,
  followable,
} from "../src/flight-bounds.ts";

void describe("flight bounds", () => {
  void it("starts at most half the platform's Worker invocations, even counting a DO call as one", () => {
    assert.equal(FOLLOW_INVOCATIONS, 16);
    assert.ok(FOLLOW_INVOCATIONS <= INVOCATIONS_MAX / 2);
  });

  void it("makes a fixed, small number of subrequests, whatever the pack", () => {
    assert.equal(FOLLOW_SUBREQUESTS, 56);
  });

  void it("follows a pack up to 2.5 GiB, program's 1.3 GB among them, and none past it", () => {
    assert.equal(FLIGHT_MAX_BYTES, 2.5 * 2 ** 30);
    assert.ok(followable(1.3e9));
    assert.ok(followable(FLIGHT_MAX_BYTES));
    assert.ok(!followable(FLIGHT_MAX_BYTES + 1));
  });
});
