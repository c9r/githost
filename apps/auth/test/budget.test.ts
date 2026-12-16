// How fast an agent spends, and when its money is running low (src/budget/ledger.ts paceOfSlots,
// src/budget/budget.ts lowOf).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Budget from "../src/budget/budget.ts";
import { paceOfSlots } from "../src/budget/ledger.ts";

const state = (
  budget: number | null,
  spent: number,
  allotted = 0,
): Budget.State => ({ ...Budget.NONE, budget, spent, allotted });

void describe("paceOfSlots", () => {
  void it("reads the hour from the slots it worked in, and the day from all of them", () => {
    assert.deepEqual(paceOfSlots([]), { perHour: 0, lastDay: 0 });
    // Ten minutes of work at 5 a slot is 60 an hour, whatever it did before.
    assert.deepEqual(paceOfSlots([5, 5]), { perHour: 60, lastDay: 10 });
    const slots = [...Array<number>(12).fill(2), ...Array<number>(20).fill(9)];
    assert.deepEqual(paceOfSlots(slots), { perHour: 24, lastDay: 204 });
  });
});

void describe("lowOf", () => {
  const pace = { perHour: 20, lastDay: 200 };
  void it("is low with less than 45 minutes, or a day, of work left", () => {
    assert.deepEqual(Budget.lowOf(state(1000, 985), pace), {
      soon: false,
      day: true,
    });
    assert.deepEqual(Budget.lowOf(state(1000, 986), pace), {
      soon: true,
      day: true,
    });
    assert.deepEqual(Budget.lowOf(state(1000, 700), pace), {
      soon: false,
      day: false,
    });
  });

  void it("doesn't count what it handed on, as left or as used", () => {
    // The lead that ran out: $229 of $730 spent, and the rest its team's.
    assert.equal(Budget.lowOf(state(730, 229, 490), pace).soon, true);
    assert.equal(Budget.lowOf(state(730, 5, 715), pace).soon, false);
  });

  void it("isn't low before half of its share is used, with no budget, or once it's spent", () => {
    const none = { soon: false, day: false };
    assert.deepEqual(Budget.lowOf(state(15, 5), pace), none);
    assert.deepEqual(Budget.lowOf(state(null, 900), pace), none);
    assert.deepEqual(Budget.lowOf(state(100, 100), pace), none);
  });
});
